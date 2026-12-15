/**
 * MongoDB Provider – UserProject (project membership) operations mixin
 */

import { ObjectId } from 'mongodb';
import type { IGroup, IGroupMember, IGroupProject, IUserProject, ProjectRole } from '../provider.interface';
import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS } from './base';
import { normalizeServicePermissions } from '@/lib/security/rbac';

/**
 * One record per membership key (user + project, group + project). A write updates the key's oldest record
 * (`OLDEST_FIRST`) and then removes the other records it read for that key (`keepOldestRecord`); removing a
 * membership removes every record of its key.
 */
const OLDEST_FIRST = { sort: { _id: 1 } } as const;

/** Records per reply of the read (ids only). */
const READ_BATCH_SIZE = 1_000;

/** Ids per delete: the records read are deleted in as many deletes as it takes. */
const DELETE_BATCH_SIZE = 1_000;

/**
 * Read all of the key's records (their ids, oldest first), keep the first one read (the anchor) and delete every
 * other one read, by `_id`, in batches. A record written after the read is never deleted: only ids read are.
 *
 * The read takes several replies on a large key (and the server may refresh its view within one), and a membership
 * can be removed and granted again in between, so the read can return a record created during it. The anchor tells:
 * these collections get records only from the upserts above, which insert only when they find no record of the key.
 * A record created during the read was therefore created when the key had no record, so the anchor, which existed
 * before the read, had been deleted by then (unless the two were inserted by grants racing each other, which this
 * keeps to the anchor). Ids are never reused, so the anchor is still missing when the read ends. If it is missing,
 * nothing is deleted: the key was removed meanwhile, and what was written after that is left to its own write. If it
 * exists, the key keeps it and loses only records read.
 *
 * Each write keeps the oldest record it read, so writes running at once never delete every record of a key between
 * them.
 */
async function keepOldestRecord(
  collection: {
    find(filter: object, options: object): { toArray(): Promise<Array<{ _id?: unknown }>> };
    findOne(filter: object, options: object): Promise<{ _id?: unknown } | null>;
    deleteMany(filter: object): Promise<unknown>;
  },
  key: Record<string, unknown>,
): Promise<void> {
  const read = await collection
    .find(key, { ...OLDEST_FIRST, projection: { _id: 1 }, batchSize: READ_BATCH_SIZE })
    .toArray();
  const ids = read.map((record) => record._id).filter((id) => id !== undefined && id !== null);
  if (ids.length < 2) return;
  const [anchor, ...others] = ids;
  if (!(await collection.findOne({ ...key, _id: anchor }, { projection: { _id: 1 } }))) return;
  for (let start = 0; start < others.length; start += DELETE_BATCH_SIZE) {
    await collection.deleteMany({ ...key, _id: { $in: others.slice(start, start + DELETE_BATCH_SIZE) } });
  }
}

export function UserProjectMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class UserProjectOps extends Base {

    // ── UserProject CRUD ─────────────────────────────────────────────────

    async findUserProject(userId: string, projectId: string): Promise<IUserProject | null> {
      const db = this.getTenantDb();
      const doc = await db.collection<IUserProject>(COLLECTIONS.userProjects).findOne({ userId, projectId });
      return doc ? this.mapUserProject(doc) : null;
    }

    async listUserProjectsByUser(userId: string): Promise<IUserProject[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IUserProject>(COLLECTIONS.userProjects)
        .find({ userId })
        .sort({ createdAt: -1 })
        .toArray();
      return docs.map((d) => this.mapUserProject(d));
    }

    async listUserProjectsByProject(projectId: string): Promise<IUserProject[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IUserProject>(COLLECTIONS.userProjects)
        .find({ projectId })
        .sort({ createdAt: -1 })
        .toArray();
      return docs.map((d) => this.mapUserProject(d));
    }

    async listUserProjectsByTenant(tenantId: string): Promise<IUserProject[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IUserProject>(COLLECTIONS.userProjects)
        .find({ tenantId })
        .sort({ createdAt: -1 })
        .toArray();
      return docs.map((d) => this.mapUserProject(d));
    }

    async upsertUserProject(
      data: Omit<IUserProject, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IUserProject> {
      const db = this.getTenantDb();
      const now = new Date();
      const servicePermissions = normalizeServicePermissions(data.servicePermissions);

      const key = { tenantId: data.tenantId, userId: data.userId, projectId: data.projectId };
      // `source` is only written when the caller states it, so a role edit
      // that does not care keeps whatever origin the row already has.
      const fields = {
        role: data.role,
        servicePermissions,
        updatedAt: now,
        ...(data.source ? { source: data.source } : {}),
      };
      const collection = db.collection<IUserProject>(COLLECTIONS.userProjects);
      const result = await collection.findOneAndUpdate(
        key,
        {
          $set: fields,
          $setOnInsert: {
            tenantId: data.tenantId,
            userId: data.userId,
            projectId: data.projectId,
            invitedBy: data.invitedBy,
            createdAt: now,
          },
        },
        { upsert: true, returnDocument: 'after', ...OLDEST_FIRST },
      );
      await keepOldestRecord(collection, key);

      return this.mapUserProject(result!);
    }

    async deleteUserProject(userId: string, projectId: string): Promise<boolean> {
      const db = this.getTenantDb();
      // Every record of the key (see keepOldestRecord).
      const result = await db.collection(COLLECTIONS.userProjects).deleteMany({ userId, projectId });
      return result.deletedCount > 0;
    }

    async deleteUserProjectsByProject(projectId: string): Promise<void> {
      const db = this.getTenantDb();
      await db.collection(COLLECTIONS.userProjects).deleteMany({ projectId });
    }

    async deleteUserProjectsByUser(userId: string): Promise<void> {
      const db = this.getTenantDb();
      await db.collection(COLLECTIONS.userProjects).deleteMany({ userId });
    }

    private mapUserProject(doc: IUserProject & { _id?: unknown }): IUserProject {
      return {
        ...doc,
        _id: doc._id instanceof ObjectId ? doc._id.toString() : String(doc._id ?? ''),
        servicePermissions: normalizeServicePermissions(doc.servicePermissions),
        source: doc.source === 'directory' ? 'directory' : 'manual',
      };
    }

    // ── Group CRUD (future) ──────────────────────────────────────────────

    async createGroup(data: Omit<IGroup, '_id' | 'createdAt' | 'updatedAt'>): Promise<IGroup> {
      const db = this.getTenantDb();
      const now = new Date();
      const payload = {
        ...data,
        source: data.source ?? 'local',
        servicePermissions: normalizeServicePermissions(data.servicePermissions),
        createdAt: now,
        updatedAt: now,
      };
      const result = await db.collection<IGroup>(COLLECTIONS.groups).insertOne(payload);
      return { ...payload, _id: result.insertedId.toString() };
    }

    async findGroupById(id: string): Promise<IGroup | null> {
      const db = this.getTenantDb();
      const oid = ObjectId.isValid(id) ? new ObjectId(id) : null;
      const doc = oid
        ? await db.collection<IGroup>(COLLECTIONS.groups).findOne({ _id: oid as unknown as IGroup['_id'] })
        : null;
      if (!doc) return null;
      return this.mapGroup(doc);
    }

    async findGroupByExternalId(externalId: string): Promise<IGroup | null> {
      const db = this.getTenantDb();
      const doc = await db.collection<IGroup>(COLLECTIONS.groups)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .findOne({ externalId } as any);
      if (!doc) return null;
      return this.mapGroup(doc);
    }

    async listGroups(tenantId: string): Promise<IGroup[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IGroup>(COLLECTIONS.groups)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .find({ tenantId } as any)
        .sort({ name: 1 })
        .toArray();
      return docs.map((d) => this.mapGroup(d));
    }

    async updateGroup(
      id: string,
      data: Partial<Pick<IGroup, 'name' | 'description' | 'updatedBy' | 'tenantRole' | 'servicePermissions' | 'source' | 'externalId'>>,
    ): Promise<IGroup | null> {
      const db = this.getTenantDb();
      const oid = ObjectId.isValid(id) ? new ObjectId(id) : null;
      if (!oid) return null;
      const patch: Record<string, unknown> = { ...data, updatedAt: new Date() };
      if (data.servicePermissions !== undefined) {
        patch.servicePermissions = normalizeServicePermissions(data.servicePermissions);
      }
      const result = await db.collection<IGroup>(COLLECTIONS.groups).findOneAndUpdate(
        { _id: oid as unknown as IGroup['_id'] },
        { $set: patch },
        { returnDocument: 'after' },
      );
      if (!result) return null;
      return this.mapGroup(result);
    }

    private mapGroup(doc: IGroup & { _id?: unknown }): IGroup {
      return {
        ...doc,
        _id: doc._id?.toString(),
        source: doc.source ?? 'local',
        servicePermissions: normalizeServicePermissions(doc.servicePermissions),
      };
    }

    async deleteGroup(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      const oid = ObjectId.isValid(id) ? new ObjectId(id) : null;
      if (!oid) return false;
      const result = await db.collection(COLLECTIONS.groups).deleteOne({ _id: oid });
      return result.deletedCount > 0;
    }

    // ── GroupMember CRUD ─────────────────────────────────────────────────

    async addGroupMember(data: Omit<IGroupMember, '_id' | 'createdAt'>): Promise<IGroupMember> {
      const db = this.getTenantDb();
      const now = new Date();
      const payload = { ...data, source: data.source ?? 'local', createdAt: now };
      await db.collection<IGroupMember>(COLLECTIONS.groupMembers).replaceOne(
        { tenantId: data.tenantId, groupId: data.groupId, userId: data.userId },
        payload,
        { upsert: true },
      );
      const doc = await db.collection<IGroupMember>(COLLECTIONS.groupMembers)
        .findOne({ tenantId: data.tenantId, groupId: data.groupId, userId: data.userId });
      return { ...doc!, _id: doc!._id?.toString() };
    }

    async removeGroupMember(groupId: string, userId: string): Promise<boolean> {
      const db = this.getTenantDb();
      // Every record of the key.
      const result = await db.collection(COLLECTIONS.groupMembers).deleteMany({ groupId, userId });
      return result.deletedCount > 0;
    }

    async listGroupMembers(groupId: string): Promise<IGroupMember[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IGroupMember>(COLLECTIONS.groupMembers).find({ groupId }).toArray();
      return docs.map((d) => ({ ...d, _id: d._id?.toString() }));
    }

    async listGroupMembersByTenant(tenantId: string): Promise<IGroupMember[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IGroupMember>(COLLECTIONS.groupMembers).find({ tenantId }).toArray();
      return docs.map((d) => ({ ...d, _id: d._id?.toString() }));
    }

    async listGroupMembersByUser(userId: string): Promise<IGroupMember[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IGroupMember>(COLLECTIONS.groupMembers).find({ userId }).toArray();
      return docs.map((d) => ({ ...d, _id: d._id?.toString() }));
    }

    // ── GroupProject CRUD ────────────────────────────────────────────────

    async upsertGroupProject(data: Omit<IGroupProject, '_id' | 'createdAt' | 'updatedAt'>): Promise<IGroupProject> {
      const db = this.getTenantDb();
      const now = new Date();
      const servicePermissions = normalizeServicePermissions(data.servicePermissions);

      const key = { tenantId: data.tenantId, groupId: data.groupId, projectId: data.projectId };
      const collection = db.collection<IGroupProject>(COLLECTIONS.groupProjects);
      const result = await collection.findOneAndUpdate(
        key,
        {
          $set: { role: data.role, servicePermissions, updatedAt: now },
          $setOnInsert: { tenantId: data.tenantId, groupId: data.groupId, projectId: data.projectId, createdAt: now },
        },
        { upsert: true, returnDocument: 'after', ...OLDEST_FIRST },
      );
      await keepOldestRecord(collection, key);

      return { ...result!, _id: result!._id?.toString(), servicePermissions };
    }

    async removeGroupProject(groupId: string, projectId: string): Promise<boolean> {
      const db = this.getTenantDb();
      // Every record of the key (see keepOldestRecord).
      const result = await db.collection(COLLECTIONS.groupProjects).deleteMany({ groupId, projectId });
      return result.deletedCount > 0;
    }

    async listGroupProjectsByProject(projectId: string): Promise<IGroupProject[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IGroupProject>(COLLECTIONS.groupProjects).find({ projectId }).toArray();
      return docs.map((d) => this.mapGroupProject(d));
    }

    async listGroupProjectsByTenant(tenantId: string): Promise<IGroupProject[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IGroupProject>(COLLECTIONS.groupProjects).find({ tenantId }).toArray();
      return docs.map((d) => this.mapGroupProject(d));
    }

    async listGroupProjectsByGroup(groupId: string): Promise<IGroupProject[]> {
      const db = this.getTenantDb();
      const docs = await db.collection<IGroupProject>(COLLECTIONS.groupProjects).find({ groupId }).toArray();
      return docs.map((d) => this.mapGroupProject(d));
    }

    async deleteGroupMembersByGroup(groupId: string): Promise<void> {
      const db = this.getTenantDb();
      await db.collection(COLLECTIONS.groupMembers).deleteMany({ groupId });
    }

    async deleteGroupProjectsByGroup(groupId: string): Promise<void> {
      const db = this.getTenantDb();
      await db.collection(COLLECTIONS.groupProjects).deleteMany({ groupId });
    }

    private mapGroupProject(d: IGroupProject & { _id?: unknown }): IGroupProject {
      return {
        ...d,
        _id: d._id?.toString(),
        servicePermissions: normalizeServicePermissions(d.servicePermissions),
        role: d.role as ProjectRole,
      };
    }
  };
}
