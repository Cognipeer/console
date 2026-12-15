/**
 * SQLite Provider – Model + usage log operations mixin
 */

import type {
  IModelReplica,
  IPiiProtectionConfig,
  IGuardrailBinding,
  IModel, IModelUsageLog, IModelUsageAggregate, IAgentTurnUsageSummary,
  ModelCategory, ModelProviderType,
} from '../provider.interface';
import type { Constructor, SqliteRow } from './types';
import { SQLiteProviderBase, TABLES } from './base';

export function ModelMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class ModelOps extends Base {

    // ── Models ──────────────────────────────────────────────────────

    async createModel(model: Omit<IModel, '_id' | 'createdAt' | 'updatedAt'>): Promise<IModel> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.models}
        (id, tenantId, projectId, platform, projectIds, name, description, key, providerKey, providerDriver, provider,
         category, modelId, isMultimodal, supportsToolCalls, settings, pricing, semanticCache,
         inputGuardrailKey, outputGuardrailKey, guardrails, replicas, piiProtection, metadata, createdBy, updatedBy, createdAt, updatedAt)
        VALUES (@id, @tenantId, @projectId, @platform, @projectIds, @name, @description, @key, @providerKey, @providerDriver, @provider,
         @category, @modelId, @isMultimodal, @supportsToolCalls, @settings, @pricing, @semanticCache,
         @inputGuardrailKey, @outputGuardrailKey, @guardrails, @replicas, @piiProtection, @metadata, @createdBy, @updatedBy, @createdAt, @updatedAt)
      `).run({
        id,
        tenantId: model.tenantId,
        projectId: model.projectId ?? null,
        platform: model.platform ? 1 : 0,
        projectIds: model.projectIds ? this.toJson(model.projectIds) : null,
        name: model.name,
        description: model.description ?? null,
        key: model.key,
        providerKey: model.providerKey,
        providerDriver: model.providerDriver ?? '',
        provider: model.provider ?? null,
        category: model.category,
        modelId: model.modelId,
        isMultimodal: this.toBoolInt(model.isMultimodal),
        supportsToolCalls: this.toBoolInt(model.supportsToolCalls),
        settings: this.toJson(model.settings ?? {}),
        pricing: this.toJson(model.pricing),
        semanticCache: model.semanticCache ? this.toJson(model.semanticCache) : null,
        inputGuardrailKey: model.inputGuardrailKey ?? null,
        outputGuardrailKey: model.outputGuardrailKey ?? null,
        // NULL, not '[]', when unbound — see mapModelRow: an empty array is an
        // operator saying "bound to nothing", NULL is "never authored" and is
        // what makes resolveBindings fall back to the two legacy keys above.
        guardrails: model.guardrails ? this.toJson(model.guardrails) : null,
        replicas: model.replicas ? this.toJson(model.replicas) : null,
        piiProtection: model.piiProtection ? this.toJson(model.piiProtection) : null,
        metadata: this.toJson(model.metadata ?? {}),
        createdBy: model.createdBy ?? null,
        updatedBy: model.updatedBy ?? null,
        createdAt: now,
        updatedAt: now,
      });

      return { ...model, _id: id, createdAt: new Date(now), updatedAt: new Date(now) };
    }

    async updateModel(id: string, data: Partial<IModel>): Promise<IModel | null> {
      const db = this.getTenantDb();
      const now = this.now();
      const sets: string[] = ['updatedAt = @updatedAt'];
      const params: Record<string, unknown> = { id, updatedAt: now };

      if (data.name !== undefined) { sets.push('name = @name'); params.name = data.name; }
      if (data.description !== undefined) { sets.push('description = @description'); params.description = data.description; }
      if (data.providerKey !== undefined) { sets.push('providerKey = @providerKey'); params.providerKey = data.providerKey; }
      if (data.providerDriver !== undefined) { sets.push('providerDriver = @providerDriver'); params.providerDriver = data.providerDriver; }
      if (data.category !== undefined) { sets.push('category = @category'); params.category = data.category; }
      if (data.modelId !== undefined) { sets.push('modelId = @modelId'); params.modelId = data.modelId; }
      if (data.isMultimodal !== undefined) { sets.push('isMultimodal = @isMultimodal'); params.isMultimodal = this.toBoolInt(data.isMultimodal); }
      if (data.supportsToolCalls !== undefined) { sets.push('supportsToolCalls = @supportsToolCalls'); params.supportsToolCalls = this.toBoolInt(data.supportsToolCalls); }
      if (data.settings !== undefined) { sets.push('settings = @settings'); params.settings = this.toJson(data.settings); }
      if (data.pricing !== undefined) { sets.push('pricing = @pricing'); params.pricing = this.toJson(data.pricing); }
      if (data.semanticCache !== undefined) { sets.push('semanticCache = @semanticCache'); params.semanticCache = data.semanticCache ? this.toJson(data.semanticCache) : null; }
      if (data.inputGuardrailKey !== undefined) { sets.push('inputGuardrailKey = @inputGuardrailKey'); params.inputGuardrailKey = data.inputGuardrailKey; }
      if (data.outputGuardrailKey !== undefined) { sets.push('outputGuardrailKey = @outputGuardrailKey'); params.outputGuardrailKey = data.outputGuardrailKey; }
      // `[]` is truthy and so survives as '[]' — clearing every binding is a
      // real operator action and must not be rewritten to the "never authored"
      // NULL, which would resurrect the deprecated legacy keys.
      if (data.guardrails !== undefined) { sets.push('guardrails = @guardrails'); params.guardrails = data.guardrails ? this.toJson(data.guardrails) : null; }
      if (data.replicas !== undefined) { sets.push('replicas = @replicas'); params.replicas = data.replicas ? this.toJson(data.replicas) : null; }
      if (data.piiProtection !== undefined) { sets.push('piiProtection = @piiProtection'); params.piiProtection = data.piiProtection ? this.toJson(data.piiProtection) : null; }
      if (data.metadata !== undefined) { sets.push('metadata = @metadata'); params.metadata = this.toJson(data.metadata); }
      if (data.updatedBy !== undefined) { sets.push('updatedBy = @updatedBy'); params.updatedBy = data.updatedBy; }
      if (data.projectId !== undefined) { sets.push('projectId = @projectId'); params.projectId = data.projectId; }
      if (data.projectIds !== undefined) { sets.push('projectIds = @projectIds'); params.projectIds = this.toJson(data.projectIds); }
      if (data.platform !== undefined) { sets.push('platform = @platform'); params.platform = data.platform ? 1 : 0; }

      db.prepare(`UPDATE ${TABLES.models} SET ${sets.join(', ')} WHERE id = @id`).run(params);
      return this.findModelById(id);
    }

    async deleteModel(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      return db.prepare(`DELETE FROM ${TABLES.models} WHERE id = @id`).run({ id }).changes > 0;
    }

    async listModels(filters?: {
      projectId?: string;
      category?: ModelCategory;
      provider?: ModelProviderType;
      providerKey?: string;
      providerDriver?: string;
    }): Promise<IModel[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [];
      const params: Record<string, unknown> = {};

      if (filters?.projectId) { clauses.push(`(projectId = @projectId OR (platform = 1 AND ${this.likeAny(['projectIds'], '@projectIdLike')} AND providerKey IN (SELECT key FROM ${TABLES.providers} WHERE platform = 1 AND (projectId = @projectId OR ${this.likeAny(['projectIds'], '@projectIdLike')}))))`); params.projectId = filters.projectId; params.projectIdLike = this.likePattern(`"${filters.projectId}"`); }
      if (filters?.category) { clauses.push('category = @category'); params.category = filters.category; }
      if (filters?.provider) { clauses.push('provider = @provider'); params.provider = filters.provider; }
      if (filters?.providerKey) { clauses.push('providerKey = @providerKey'); params.providerKey = filters.providerKey; }
      if (filters?.providerDriver) { clauses.push('providerDriver = @providerDriver'); params.providerDriver = filters.providerDriver; }

      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT * FROM ${TABLES.models} ${where} ORDER BY createdAt DESC`)
        .all(params) as SqliteRow[];
      return rows.map((r) => this.mapModelRow(r));
    }

    async findModelById(id: string, projectId?: string): Promise<IModel | null> {
      const db = this.getTenantDb();
      let sql = `SELECT * FROM ${TABLES.models} WHERE id = @id`;
      const params: Record<string, unknown> = { id };
      if (projectId) { sql += ` AND (projectId = @projectId OR (platform = 1 AND ${this.likeAny(['projectIds'], '@projectIdLike')} AND providerKey IN (SELECT key FROM ${TABLES.providers} WHERE platform = 1 AND (projectId = @projectId OR ${this.likeAny(['projectIds'], '@projectIdLike')}))))`; params.projectId = projectId; params.projectIdLike = this.likePattern(`"${projectId}"`); }
      const row = db.prepare(sql).get(params) as SqliteRow | undefined;
      return row ? this.mapModelRow(row) : null;
    }

    async findModelByKey(key: string, projectId?: string): Promise<IModel | null> {
      const db = this.getTenantDb();
      let sql = `SELECT * FROM ${TABLES.models} WHERE key = @key`;
      const params: Record<string, unknown> = { key };
      if (projectId) { sql += ` AND (projectId = @projectId OR (platform = 1 AND ${this.likeAny(['projectIds'], '@projectIdLike')} AND providerKey IN (SELECT key FROM ${TABLES.providers} WHERE platform = 1 AND (projectId = @projectId OR ${this.likeAny(['projectIds'], '@projectIdLike')}))))`; params.projectId = projectId; params.projectIdLike = this.likePattern(`"${projectId}"`); }
      const row = db.prepare(sql).get(params) as SqliteRow | undefined;
      return row ? this.mapModelRow(row) : null;
    }

    // ── Usage logs ──────────────────────────────────────────────────

    async createModelUsageLog(log: Omit<IModelUsageLog, '_id' | 'createdAt'> & { createdAt?: Date }): Promise<IModelUsageLog> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = log.createdAt instanceof Date && Number.isFinite(log.createdAt.getTime()) ? log.createdAt.toISOString() : this.now();

      db.prepare(`
        INSERT INTO ${TABLES.modelUsageLogs}
        (id, tenantId, projectId, modelKey, modelId, requestId, route, status,
         providerRequest, providerResponse, errorMessage, latencyMs,
         inputTokens, outputTokens, cachedInputTokens, cachedWriteTokens, totalTokens, finishReason, reasoningTokens, toolCalls, cacheHit, pricingSnapshot, routing, served, servedFor,
         userId, apiTokenId, actorType, agentKey, channel, conversationId, turnId, runId, traceSessionId, kbRestricted, createdAt)
        VALUES (@id, @tenantId, @projectId, @modelKey, @modelId, @requestId, @route, @status,
         @providerRequest, @providerResponse, @errorMessage, @latencyMs,
         @inputTokens, @outputTokens, @cachedInputTokens, @cachedWriteTokens, @totalTokens, @finishReason, @reasoningTokens, @toolCalls, @cacheHit, @pricingSnapshot, @routing, @served, @servedFor,
         @userId, @apiTokenId, @actorType, @agentKey, @channel, @conversationId, @turnId, @runId, @traceSessionId, @kbRestricted, @createdAt)
      `).run({
        id,
        kbRestricted: log.kbRestricted && log.kbRestricted.length > 0 ? this.toJson(log.kbRestricted) : null,
        agentKey: log.agentKey ?? null,
        channel: log.channel ?? null,
        conversationId: log.conversationId ?? null,
        turnId: log.turnId ?? null,
        runId: log.runId ?? null,
        traceSessionId: log.traceSessionId ?? null,
        tenantId: log.tenantId,
        projectId: log.projectId ?? null,
        userId: log.userId ?? null,
        apiTokenId: log.apiTokenId ?? null,
        actorType: log.actorType ?? null,
        modelKey: log.modelKey,
        modelId: log.modelId ?? null,
        requestId: log.requestId,
        route: log.route,
        status: log.status,
        providerRequest: this.toJson(log.providerRequest),
        providerResponse: this.toJson(log.providerResponse),
        errorMessage: log.errorMessage ?? null,
        latencyMs: log.latencyMs ?? null,
        inputTokens: log.inputTokens,
        outputTokens: log.outputTokens,
        cachedInputTokens: log.cachedInputTokens ?? 0,
        cachedWriteTokens: log.cachedWriteTokens ?? 0,
        totalTokens: log.totalTokens,
        finishReason: log.finishReason ?? null,
        reasoningTokens: log.reasoningTokens ?? null,
        toolCalls: log.toolCalls ?? 0,
        cacheHit: this.toBoolInt(log.cacheHit),
        pricingSnapshot: log.pricingSnapshot ? this.toJson(log.pricingSnapshot) : null,
        routing: log.routing ? this.toJson(log.routing) : null,
        served: log.served ? this.toJson(log.served) : null,
        servedFor: log.servedFor ?? null,
        createdAt: now,
      });

      return { ...log, _id: id, createdAt: new Date(now) };
    }

    async listModelUsageLogs(
      modelKey: string,
      options?: { limit?: number; skip?: number; from?: Date; to?: Date; includeServedFor?: boolean },
      projectId?: string,
    ): Promise<IModelUsageLog[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [options?.includeServedFor ? '(modelKey = @modelKey OR servedFor = @modelKey)' : 'modelKey = @modelKey'];
      const params: Record<string, unknown> = { modelKey };

      if (projectId) { clauses.push('projectId = @projectId'); params.projectId = projectId; }
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }

      const limit = options?.limit ?? 50;
      const skip = options?.skip ?? 0;
      const where = `WHERE ${clauses.join(' AND ')}`;

      const rows = db.prepare(
        `SELECT * FROM ${TABLES.modelUsageLogs} ${where} ORDER BY createdAt DESC, id DESC LIMIT @limit OFFSET @skip`,
      ).all({ ...params, limit, skip }) as SqliteRow[];

      return rows.map((r) => this.mapUsageRow(r));
    }

    async listRoutedUsageLogs(
      routerKey: string,
      options?: { from?: Date; to?: Date; limit?: number },
      projectId?: string,
    ): Promise<IModelUsageLog[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [
        "json_extract(routing, '$.routerKey') = @routerKey",
        "json_extract(routing, '$.role') IN ('child', 'decider')",
      ];
      const params: Record<string, unknown> = { routerKey };
      if (projectId) { clauses.push('projectId = @projectId'); params.projectId = projectId; }
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }
      const limit = Math.min(Math.max(1, options?.limit ?? 5_000), 10_000);
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.modelUsageLogs} WHERE ${clauses.join(' AND ')} ORDER BY createdAt DESC LIMIT @limit`,
      ).all({ ...params, limit }) as SqliteRow[];
      return rows.map((r) => ({ ...this.mapUsageRow(r), providerRequest: {}, providerResponse: {} }));
    }

    async summarizeModelUsageForTurn(
      conversationId: string,
      turnId: string,
      projectId?: string,
    ): Promise<IAgentTurnUsageSummary> {
      const db = this.getTenantDb();
      const clauses = ['conversationId = @conversationId', 'turnId = @turnId'];
      const params: Record<string, unknown> = { conversationId, turnId };
      if (projectId) { clauses.push('projectId = @projectId'); params.projectId = projectId; }
      const row = db.prepare(`
        SELECT
          COUNT(*) as calls,
          SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errorCalls,
          SUM(inputTokens) as inputTokens,
          SUM(outputTokens) as outputTokens,
          SUM(COALESCE(cachedInputTokens, 0)) as cachedInputTokens,
          SUM(COALESCE(cachedWriteTokens, 0)) as cachedWriteTokens,
          SUM(COALESCE(reasoningTokens, 0)) as reasoningTokens,
          SUM(totalTokens) as totalTokens,
          SUM(COALESCE(json_extract(pricingSnapshot, '$.totalCost'), 0)) as costUsd,
          MAX(createdAt) as lastAt
        FROM ${TABLES.modelUsageLogs} WHERE ${clauses.join(' AND ')}
      `).get(params) as SqliteRow;
      const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
      return {
        calls: num(row.calls),
        errorCalls: num(row.errorCalls),
        inputTokens: num(row.inputTokens),
        outputTokens: num(row.outputTokens),
        cachedInputTokens: num(row.cachedInputTokens),
        cachedWriteTokens: num(row.cachedWriteTokens),
        reasoningTokens: num(row.reasoningTokens),
        totalTokens: num(row.totalTokens),
        costUsd: num(row.costUsd),
        ...(row.lastAt ? { lastAt: new Date(row.lastAt as string) } : {}),
      };
    }

    async aggregateModelUsage(
      modelKey: string,
      options?: { from?: Date; to?: Date; groupBy?: 'hour' | 'day' | 'month' },
      projectId?: string,
    ): Promise<IModelUsageAggregate> {
      const db = this.getTenantDb();
      const clauses: string[] = ['modelKey = @modelKey'];
      const params: Record<string, unknown> = { modelKey };

      if (projectId) { clauses.push('projectId = @projectId'); params.projectId = projectId; }
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }

      const where = `WHERE ${clauses.join(' AND ')}`;

      // `pricingSnapshot` is stored as JSON text here (Mongo stores it as a
      // subdocument and sums `$pricingSnapshot.totalCost`). Without these
      // json_extract sums this provider returned no cost at all, so every
      // SQLite deployment — which includes the docker-compose quickstart —
      // showed an empty Spend column in the Model Hub while the numbers were
      // sitting in the column unread.
      const agg = db.prepare(`
        SELECT
          COUNT(*) as totalCalls,
          SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as successCalls,
          SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errorCalls,
          SUM(inputTokens) as totalInputTokens,
          SUM(outputTokens) as totalOutputTokens,
          SUM(COALESCE(cachedInputTokens, 0)) as totalCachedInputTokens,
          SUM(COALESCE(cachedWriteTokens, 0)) as totalCachedWriteTokens,
          SUM(totalTokens) as totalTokens,
          SUM(COALESCE(toolCalls, 0)) as totalToolCalls,
          SUM(CASE WHEN cacheHit = 1 THEN 1 ELSE 0 END) as cacheHits,
          SUM(CASE WHEN status = 'success' AND (cacheHit = 0 OR cacheHit IS NULL) THEN 1 ELSE 0 END) as cacheMisses,
          AVG(latencyMs) as avgLatencyMs,
          COUNT(latencyMs) as latencySamples,
          SUM(COALESCE(json_extract(pricingSnapshot, '$.totalCost'), 0)) as totalCost,
          SUM(COALESCE(json_extract(pricingSnapshot, '$.inputCost'), 0)) as inputCost,
          SUM(COALESCE(json_extract(pricingSnapshot, '$.outputCost'), 0)) as outputCost,
          SUM(COALESCE(json_extract(pricingSnapshot, '$.cachedCost'), 0)) as cachedCost,
          SUM(COALESCE(json_extract(pricingSnapshot, '$.cacheWriteCost'), 0)) as cacheWriteCost
        FROM ${TABLES.modelUsageLogs} ${where}
      `).get(params) as SqliteRow;

      // Mongo takes `$first` of the currency across the matched rows, which is
      // unordered; LIMIT 1 over the same set is the equivalent.
      const currencyRow = db.prepare(`
        SELECT json_extract(pricingSnapshot, '$.currency') as currency
        FROM ${TABLES.modelUsageLogs} ${where}
          AND pricingSnapshot IS NOT NULL
          AND json_extract(pricingSnapshot, '$.currency') IS NOT NULL
        LIMIT 1
      `).get(params) as SqliteRow | undefined;

      const totalCost = (agg.totalCost as number) ?? 0;

      const result: IModelUsageAggregate = {
        modelKey,
        totalCalls: (agg.totalCalls as number) ?? 0,
        successCalls: (agg.successCalls as number) ?? 0,
        errorCalls: (agg.errorCalls as number) ?? 0,
        totalInputTokens: (agg.totalInputTokens as number) ?? 0,
        totalOutputTokens: (agg.totalOutputTokens as number) ?? 0,
        totalCachedInputTokens: (agg.totalCachedInputTokens as number) ?? 0,
        totalCachedWriteTokens: (agg.totalCachedWriteTokens as number) ?? 0,
        totalTokens: (agg.totalTokens as number) ?? 0,
        totalToolCalls: (agg.totalToolCalls as number) ?? 0,
        cacheHits: (agg.cacheHits as number) ?? 0,
        cacheMisses: (agg.cacheMisses as number) ?? 0,
        avgLatencyMs: (agg.avgLatencyMs as number) ?? null,
        latencySamples: Number(agg.latencySamples ?? 0),
        // Mirrors the Mongo provider: omitted entirely when nothing is priced,
        // so callers can distinguish "no pricing configured" from "$0".
        ...(totalCost
          ? {
              costSummary: {
                currency: (currencyRow?.currency as string) || 'USD',
                totalCost,
                inputCost: (agg.inputCost as number) ?? 0,
                outputCost: (agg.outputCost as number) ?? 0,
                cachedCost: (agg.cachedCost as number) ?? 0,
                cacheWriteCost: (agg.cacheWriteCost as number) ?? 0,
              },
            }
          : {}),
      };

      // Timeseries
      if (options?.groupBy) {
        const groupBy = options.groupBy;
        let strftime: string;
        if (groupBy === 'hour') strftime = '%Y-%m-%dT%H:00:00Z';
        else if (groupBy === 'month') strftime = '%Y-%m-01T00:00:00Z';
        else strftime = '%Y-%m-%dT00:00:00Z';

        const tsRows = db.prepare(`
          SELECT
            strftime('${strftime}', createdAt) as period,
            COUNT(*) as callCount,
            SUM(inputTokens) as inputTokens,
            SUM(outputTokens) as outputTokens,
            SUM(COALESCE(cachedInputTokens, 0)) as cachedInputTokens,
            SUM(COALESCE(cachedWriteTokens, 0)) as cachedWriteTokens,
            SUM(totalTokens) as totalTokens,
            SUM(CASE WHEN cacheHit = 1 THEN 1 ELSE 0 END) as cacheHits,
            SUM(COALESCE(json_extract(pricingSnapshot, '$.totalCost'), 0)) as totalCost
          FROM ${TABLES.modelUsageLogs} ${where}
          GROUP BY period
          ORDER BY period ASC
        `).all(params) as SqliteRow[];

        result.timeseries = tsRows.map((r) => ({
          period: r.period as string,
          callCount: (r.callCount as number) ?? 0,
          inputTokens: (r.inputTokens as number) ?? 0,
          outputTokens: (r.outputTokens as number) ?? 0,
          cachedInputTokens: (r.cachedInputTokens as number) ?? 0,
          cachedWriteTokens: (r.cachedWriteTokens as number) ?? 0,
          totalTokens: (r.totalTokens as number) ?? 0,
          totalCost: (r.totalCost as number) ?? 0,
          cacheHits: (r.cacheHits as number) ?? 0,
        }));
      }

      return result;
    }

    // ── Row mappers ──────────────────────────────────────────────────

    protected mapModelRow(r: SqliteRow): IModel {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: r.projectId as string | undefined,
        platform: r.platform === 1 || r.platform === true ? true : undefined,
        projectIds: r.projectIds ? this.parseJson<string[]>(r.projectIds, []) : undefined,
        name: r.name as string,
        description: r.description as string | undefined,
        key: r.key as string,
        providerKey: r.providerKey as string,
        providerDriver: r.providerDriver as string,
        provider: r.provider as ModelProviderType | undefined,
        category: r.category as ModelCategory,
        modelId: r.modelId as string,
        isMultimodal: this.fromBoolInt(r.isMultimodal),
        supportsToolCalls: this.fromBoolInt(r.supportsToolCalls),
        settings: this.parseJson(r.settings, {}),
        pricing: this.parseJson(r.pricing, { inputTokenPer1M: 0, outputTokenPer1M: 0 }),
        semanticCache: r.semanticCache ? this.parseJson(r.semanticCache, undefined) : undefined,
        inputGuardrailKey: r.inputGuardrailKey as string | undefined,
        outputGuardrailKey: r.outputGuardrailKey as string | undefined,
        // An absent column (pre-migration row) or a NULL MUST come back as
        // undefined, never []: resolveBindings reads undefined as "fall back to
        // the legacy keys above" and [] as "authored, bound to nothing", so []
        // here would disarm every guardrail on every model on upgrade.
        // Array-ness is the only structural marker of a real binding list —
        // toJson(undefined) stores the string "null", which parses to a literal
        // null rather than to the fallback.
        guardrails: ((): IGuardrailBinding[] | undefined => {
          const parsed = this.parseJson<IGuardrailBinding[] | null>(r.guardrails, null);
          return Array.isArray(parsed) ? parsed : undefined;
        })(),
        // Same undefined-vs-[] care as `guardrails`: an empty array here would
        // mean "pooled, with nowhere to send traffic", which is not what a
        // pre-pool row is saying.
        replicas: ((): IModelReplica[] | undefined => {
          const parsed = this.parseJson<IModelReplica[] | null>(r.replicas, null);
          return Array.isArray(parsed) ? parsed : undefined;
        })(),
        piiProtection: r.piiProtection ? this.parseJson<IPiiProtectionConfig | null>(r.piiProtection, null) : undefined,
        metadata: this.parseJson(r.metadata, {}),
        createdBy: r.createdBy as string | undefined,
        updatedBy: r.updatedBy as string | undefined,
        createdAt: this.toDate(r.createdAt),
        updatedAt: this.toDate(r.updatedAt),
      };
    }

    protected mapUsageRow(r: SqliteRow): IModelUsageLog {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: r.projectId as string | undefined,
        modelKey: r.modelKey as string,
        modelId: r.modelId as string | undefined,
        requestId: r.requestId as string,
        route: r.route as string,
        status: r.status as IModelUsageLog['status'],
        providerRequest: this.parseJson(r.providerRequest, {}),
        providerResponse: this.parseJson(r.providerResponse, {}),
        errorMessage: r.errorMessage as string | undefined,
        latencyMs: r.latencyMs as number | undefined,
        inputTokens: (r.inputTokens as number) ?? 0,
        outputTokens: (r.outputTokens as number) ?? 0,
        cachedInputTokens: (r.cachedInputTokens as number) ?? 0,
        cachedWriteTokens: r.cachedWriteTokens == null ? undefined : Number(r.cachedWriteTokens),
        totalTokens: (r.totalTokens as number) ?? 0,
        finishReason: (r.finishReason as string | null) ?? undefined,
        reasoningTokens: r.reasoningTokens == null ? undefined : Number(r.reasoningTokens),
        toolCalls: (r.toolCalls as number) ?? 0,
        cacheHit: this.fromBoolInt(r.cacheHit),
        pricingSnapshot: r.pricingSnapshot ? this.parseJson(r.pricingSnapshot, undefined) : undefined,
        routing: r.routing ? this.parseJson(r.routing, undefined) : undefined,
        served: r.served ? this.parseJson(r.served, undefined) : undefined,
        servedFor: (r.servedFor as string | null) ?? undefined,
        userId: (r.userId as string | null) ?? undefined,
        apiTokenId: (r.apiTokenId as string | null) ?? undefined,
        actorType: (r.actorType as IModelUsageLog['actorType'] | null) ?? undefined,
        agentKey: (r.agentKey as string | null) ?? undefined,
        channel: (r.channel as string | null) ?? undefined,
        conversationId: (r.conversationId as string | null) ?? undefined,
        turnId: (r.turnId as string | null) ?? undefined,
        runId: (r.runId as string | null) ?? undefined,
        traceSessionId: (r.traceSessionId as string | null) ?? undefined,
        ...(() => {
          const kbRestricted = r.kbRestricted ? this.parseJson<string[]>(r.kbRestricted, []) : [];
          return kbRestricted.length > 0 ? { kbRestricted } : {};
        })(),
        createdAt: this.toDate(r.createdAt),
      };
    }
  };
}
