/**
 * SQLite Provider – PII Policy operations mixin
 *
 * CRUD for tenant-scoped PII policies. Policies are reusable named configurations
 * that the PII service consumes for detect / redact / mask / scan operations.
 */

import type { IPiiPolicy, IPiiScanLog } from '../provider.interface';
import { clampSkip, sqlLimit } from '../provider/paging';
import type { Constructor, SqliteRow } from './types';
import { SQLiteProviderBase, TABLES } from './base';

export function PiiPolicyMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class PiiPolicyOps extends Base {
    async createPiiPolicy(
      policy: Omit<IPiiPolicy, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IPiiPolicy> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.piiPolicies}
        (id, tenantId, projectId, key, name, description, defaultAction, engine,
         categories, customPatterns, languages, enabled, metadata, detection,
         createdBy, updatedBy, createdAt, updatedAt)
        VALUES (@id, @tenantId, @projectId, @key, @name, @description, @defaultAction, @engine,
         @categories, @customPatterns, @languages, @enabled, @metadata, @detection,
         @createdBy, @updatedBy, @createdAt, @updatedAt)
      `).run({
        id,
        tenantId: policy.tenantId,
        projectId: policy.projectId ?? null,
        key: policy.key,
        name: policy.name,
        description: policy.description ?? null,
        defaultAction: policy.defaultAction,
        engine: policy.engine ?? null,
        categories: this.toJson(policy.categories ?? {}),
        customPatterns: this.toJson(policy.customPatterns ?? []),
        languages: this.toJson(policy.languages ?? []),
        enabled: this.toBoolInt(policy.enabled),
        metadata: this.toJson(policy.metadata ?? {}),
        detection: policy.detection ? this.toJson(policy.detection) : null,
        createdBy: policy.createdBy,
        updatedBy: policy.updatedBy ?? null,
        createdAt: now,
        updatedAt: now,
      });

      return { ...policy, _id: id, createdAt: new Date(now), updatedAt: new Date(now) };
    }

    async updatePiiPolicy(
      id: string,
      data: Partial<Omit<IPiiPolicy, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IPiiPolicy | null> {
      const db = this.getTenantDb();
      const now = this.now();
      const sets: string[] = ['updatedAt = @updatedAt'];
      const params: Record<string, unknown> = { id, updatedAt: now };

      if (data.name !== undefined) { sets.push('name = @name'); params.name = data.name; }
      if (data.description !== undefined) { sets.push('description = @description'); params.description = data.description; }
      if (data.defaultAction !== undefined) { sets.push('defaultAction = @defaultAction'); params.defaultAction = data.defaultAction; }
      if (data.engine !== undefined) { sets.push('engine = @engine'); params.engine = data.engine; }
      if (data.categories !== undefined) { sets.push('categories = @categories'); params.categories = this.toJson(data.categories); }
      if (data.customPatterns !== undefined) { sets.push('customPatterns = @customPatterns'); params.customPatterns = this.toJson(data.customPatterns); }
      if (data.languages !== undefined) { sets.push('languages = @languages'); params.languages = this.toJson(data.languages); }
      if (data.enabled !== undefined) { sets.push('enabled = @enabled'); params.enabled = this.toBoolInt(data.enabled); }
      if (data.metadata !== undefined) { sets.push('metadata = @metadata'); params.metadata = this.toJson(data.metadata); }
      if (data.detection !== undefined) { sets.push('detection = @detection'); params.detection = data.detection ? this.toJson(data.detection) : null; }
      if (data.updatedBy !== undefined) { sets.push('updatedBy = @updatedBy'); params.updatedBy = data.updatedBy; }
      if (data.projectId !== undefined) { sets.push('projectId = @projectId'); params.projectId = data.projectId; }

      db.prepare(`UPDATE ${TABLES.piiPolicies} SET ${sets.join(', ')} WHERE id = @id`).run(params);
      return this.findPiiPolicyById(id);
    }

    async deletePiiPolicy(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      return db.prepare(`DELETE FROM ${TABLES.piiPolicies} WHERE id = @id`).run({ id }).changes === 1;
    }

    async findPiiPolicyById(id: string): Promise<IPiiPolicy | null> {
      const db = this.getTenantDb();
      const row = db.prepare(`SELECT * FROM ${TABLES.piiPolicies} WHERE id = @id`).get({ id }) as SqliteRow | undefined;
      return row ? this.mapPiiPolicyRow(row) : null;
    }

    async findPiiPolicyByKey(key: string, projectId?: string | null): Promise<IPiiPolicy | null> {
      const db = this.getTenantDb();
      const clauses: string[] = ['key = @key'];
      const params: Record<string, unknown> = { key };
      // Same three-way contract as findGuardrailByKey: null = tenant-wide only
      // (`createPiiPolicy` writes `projectId ?? null`).
      if (projectId === null) clauses.push('projectId IS NULL');
      else if (projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = projectId; }
      const row = db.prepare(
        `SELECT * FROM ${TABLES.piiPolicies} WHERE ${clauses.join(' AND ')}`,
      ).get(params) as SqliteRow | undefined;
      return row ? this.mapPiiPolicyRow(row) : null;
    }

    async listPiiPolicies(filters?: {
      projectId?: string;
      enabled?: boolean;
      search?: string;
    }): Promise<IPiiPolicy[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [];
      const params: Record<string, unknown> = {};
      if (filters?.projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = filters.projectId; }
      if (filters?.enabled !== undefined) { clauses.push('enabled = @enabled'); params.enabled = this.toBoolInt(filters.enabled); }
      if (filters?.search) {
        clauses.push(this.likeAny(['name', 'description', 'key'], '@search'));
        params.search = this.likePattern(filters.search);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.piiPolicies} ${where} ORDER BY createdAt DESC`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapPiiPolicyRow(r));
    }

    protected mapPiiPolicyRow(r: SqliteRow): IPiiPolicy {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: r.projectId as string | undefined,
        key: r.key as string,
        name: r.name as string,
        description: r.description as string | undefined,
        defaultAction: r.defaultAction as IPiiPolicy['defaultAction'],
        engine: (r.engine as IPiiPolicy['engine']) ?? undefined,
        categories: this.parseJson(r.categories, {}),
        customPatterns: this.parseJson(r.customPatterns, []),
        languages: this.parseJson(r.languages, []),
        enabled: this.fromBoolInt(r.enabled),
        metadata: this.parseJson(r.metadata, {}),
        detection: r.detection ? this.parseJson(r.detection, undefined) : undefined,
        createdBy: r.createdBy as string,
        updatedBy: r.updatedBy as string | undefined,
        createdAt: this.toDate(r.createdAt),
        updatedAt: this.toDate(r.updatedAt),
      };
    }

    // ── PII scan logs (metadata only) ────────────────────────────────

    async createPiiScanLog(log: Omit<IPiiScanLog, '_id' | 'createdAt'>): Promise<void> {
      const db = this.getTenantDb();
      db.prepare(`
        INSERT INTO ${TABLES.piiScanLogs}
        (id, tenantId, projectId, policyId, policyKey, policyName, operation, action, inputLength, findingCount,
         categories, hasBlocking, languages, latencyMs, source, requestId, userId, apiTokenId, actorType, createdAt)
        VALUES (@id, @tenantId, @projectId, @policyId, @policyKey, @policyName, @operation, @action, @inputLength, @findingCount,
         @categories, @hasBlocking, @languages, @latencyMs, @source, @requestId, @userId, @apiTokenId, @actorType, @createdAt)
      `).run({
        id: this.newId(),
        tenantId: log.tenantId,
        projectId: log.projectId ?? null,
        policyId: log.policyId ?? null,
        policyKey: log.policyKey ?? null,
        policyName: log.policyName ?? null,
        operation: log.operation,
        action: log.action ?? null,
        inputLength: log.inputLength,
        findingCount: log.findingCount,
        categories: this.toJson(log.categories ?? {}),
        hasBlocking: this.toBoolInt(log.hasBlocking),
        languages: log.languages ? this.toJson(log.languages) : null,
        latencyMs: log.latencyMs ?? null,
        source: log.source,
        requestId: log.requestId ?? null,
        userId: log.userId ?? null,
        apiTokenId: log.apiTokenId ?? null,
        actorType: log.actorType ?? null,
        createdAt: this.now(),
      });
    }

    async listPiiScanLogs(
      policyId: string,
      options?: { limit?: number; skip?: number; from?: Date; to?: Date },
    ): Promise<IPiiScanLog[]> {
      const db = this.getTenantDb();
      const clauses: string[] = ['policyId = @policyId'];
      const params: Record<string, unknown> = { policyId };
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }
      const limit = sqlLimit(options?.limit, 50);
      const skip = clampSkip(options?.skip);
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.piiScanLogs} WHERE ${clauses.join(' AND ')} ORDER BY createdAt DESC, rowid DESC LIMIT ${limit} OFFSET ${skip}`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapPiiScanLogRow(r));
    }

    protected mapPiiScanLogRow(r: SqliteRow): IPiiScanLog {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: (r.projectId as string | null) ?? undefined,
        policyId: (r.policyId as string | null) ?? undefined,
        policyKey: (r.policyKey as string | null) ?? undefined,
        policyName: (r.policyName as string | null) ?? undefined,
        operation: r.operation as IPiiScanLog['operation'],
        action: (r.action as IPiiScanLog['action'] | null) ?? undefined,
        inputLength: Number(r.inputLength ?? 0),
        findingCount: Number(r.findingCount ?? 0),
        categories: this.parseJson(r.categories, {}),
        hasBlocking: this.fromBoolInt(r.hasBlocking),
        languages: r.languages ? this.parseJson(r.languages, undefined) : undefined,
        latencyMs: r.latencyMs == null ? undefined : Number(r.latencyMs),
        source: r.source as IPiiScanLog['source'],
        requestId: (r.requestId as string | null) ?? undefined,
        userId: (r.userId as string | null) ?? undefined,
        apiTokenId: (r.apiTokenId as string | null) ?? undefined,
        actorType: (r.actorType as IPiiScanLog['actorType'] | null) ?? undefined,
        createdAt: this.toDate(r.createdAt),
      };
    }
  };
}
