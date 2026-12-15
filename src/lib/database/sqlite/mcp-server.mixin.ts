/**
 * SQLite Provider – MCP Server operations mixin
 *
 * Includes MCP server CRUD, request logging, audit logging and aggregation.
 *
 * Legacy-schema note: tenant DBs created before the MCP Hub keep NOT NULL on
 * `openApiSpec`/`upstreamBaseUrl`. Non-openapi sources therefore persist ''
 * and the row mappers translate '' back to undefined.
 */

import type {
  IMcpServer,
  IMcpAuditLog,
  IMcpRequestLog,
  IMcpRequestAggregate,
  McpLogServerScope,
  McpRequestLogFilter,
  IMcpToolRequestSummary,
  McpServerStatus,
  McpServerWriteFence,
  OwnedResourceListFilter,
} from '../provider.interface';
import { mcpLogExtraSqlClauses, mcpOutcomeSqlCondition } from '../provider/mcpLogOutcome';
import type { Constructor, SqliteRow } from './types';
import { clampSkip, sqlLimit } from '../provider/paging';
import { nextWriteTime, sameInstant } from '../provider/writeFence';
import { ownerKeyOfResource, resourceOwnerOfKey } from '../provider/ownerKeys';
import { SQLiteProviderBase, TABLES } from './base';

/**
 * Build the WHERE clause matching a server's request logs by its durable
 * `serverId`. `serverKey` is never matched: a deleted-and-recreated server
 * regenerates the same name-derived key and must not adopt its predecessor's
 * logs. Mutates `params` with the scope's bound parameter.
 */
function mcpLogScopeClause(scope: McpLogServerScope, params: Record<string, unknown>): string {
  params.scopeServerId = scope.serverId;
  return 'serverId = @scopeServerId';
}

export function McpServerMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class McpServerOps extends Base {
    // ── MCP Server CRUD ──────────────────────────────────────────────

    async createMcpServer(
      server: Omit<IMcpServer, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IMcpServer> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.mcpServers}
        (id, tenantId, projectId, key, name, description, sourceType, openApiSpec, remoteConfig,
         stdioConfig, tools, toolsDiscoveredAt, upstreamBaseUrl, upstreamAuth, exposure,
         guardrail, access, owner, ownerAgentId, status, endpointSlug, totalRequests, lastError, metadata,
         createdBy, updatedBy, createdAt, updatedAt)
        VALUES (@id, @tenantId, @projectId, @key, @name, @description, @sourceType, @openApiSpec,
         @remoteConfig, @stdioConfig, @tools, @toolsDiscoveredAt, @upstreamBaseUrl, @upstreamAuth,
         @exposure, @guardrail, @access, @owner, @ownerAgentId, @status, @endpointSlug, @totalRequests,
         @lastError, @metadata, @createdBy, @updatedBy, @createdAt, @updatedAt)
      `).run({
        id,
        tenantId: server.tenantId,
        projectId: server.projectId ?? null,
        key: server.key,
        name: server.name,
        description: server.description ?? null,
        sourceType: server.sourceType ?? 'openapi',
        openApiSpec: server.openApiSpec ?? '',
        remoteConfig: server.remoteConfig ? this.toJson(server.remoteConfig) : null,
        stdioConfig: server.stdioConfig ? this.toJson(server.stdioConfig) : null,
        tools: this.toJson(server.tools ?? []),
        toolsDiscoveredAt: server.toolsDiscoveredAt ? server.toolsDiscoveredAt.toISOString() : null,
        upstreamBaseUrl: server.upstreamBaseUrl ?? '',
        upstreamAuth: this.toJson(server.upstreamAuth ?? {}),
        exposure: server.exposure ? this.toJson(server.exposure) : null,
        guardrail: server.guardrail ? this.toJson(server.guardrail) : null,
        access: server.access ? this.toJson(server.access) : null,
        owner: server.owner ? this.toJson(server.owner) : null,
        ownerAgentId: ownerKeyOfResource(server.owner),
        status: server.status,
        endpointSlug: server.endpointSlug,
        totalRequests: server.totalRequests ?? 0,
        lastError: server.lastError ? this.toJson(server.lastError) : null,
        metadata: this.toJson(server.metadata ?? {}),
        createdBy: server.createdBy,
        updatedBy: server.updatedBy ?? null,
        createdAt: now,
        updatedAt: now,
      });

      return { ...server, _id: id, createdAt: new Date(now), updatedAt: new Date(now) };
    }

    async updateMcpServer(
      id: string,
      data: Partial<Omit<IMcpServer, 'tenantId' | 'createdBy'>>,
      fence?: McpServerWriteFence,
    ): Promise<IMcpServer | null> {
      const db = this.getTenantDb();
      const sets: string[] = ['updatedAt = @updatedAt'];
      const params: Record<string, unknown> = { id, updatedAt: this.now() };

      if (data.key !== undefined) { sets.push('key = @key'); params.key = data.key; }
      if (data.name !== undefined) { sets.push('name = @name'); params.name = data.name; }
      if (data.description !== undefined) { sets.push('description = @description'); params.description = data.description; }
      if (data.sourceType !== undefined) { sets.push('sourceType = @sourceType'); params.sourceType = data.sourceType; }
      if (data.openApiSpec !== undefined) { sets.push('openApiSpec = @openApiSpec'); params.openApiSpec = data.openApiSpec ?? ''; }
      if (data.remoteConfig !== undefined) { sets.push('remoteConfig = @remoteConfig'); params.remoteConfig = data.remoteConfig ? this.toJson(data.remoteConfig) : null; }
      if (data.stdioConfig !== undefined) { sets.push('stdioConfig = @stdioConfig'); params.stdioConfig = data.stdioConfig ? this.toJson(data.stdioConfig) : null; }
      if (data.tools !== undefined) { sets.push('tools = @tools'); params.tools = this.toJson(data.tools); }
      if (data.toolsDiscoveredAt !== undefined) { sets.push('toolsDiscoveredAt = @toolsDiscoveredAt'); params.toolsDiscoveredAt = data.toolsDiscoveredAt ? data.toolsDiscoveredAt.toISOString() : null; }
      if (data.upstreamBaseUrl !== undefined) { sets.push('upstreamBaseUrl = @upstreamBaseUrl'); params.upstreamBaseUrl = data.upstreamBaseUrl ?? ''; }
      if (data.upstreamAuth !== undefined) { sets.push('upstreamAuth = @upstreamAuth'); params.upstreamAuth = this.toJson(data.upstreamAuth); }
      if (data.exposure !== undefined) { sets.push('exposure = @exposure'); params.exposure = data.exposure ? this.toJson(data.exposure) : null; }
      if (data.guardrail !== undefined) { sets.push('guardrail = @guardrail'); params.guardrail = data.guardrail ? this.toJson(data.guardrail) : null; }
      if (data.access !== undefined) { sets.push('access = @access'); params.access = data.access ? this.toJson(data.access) : null; }
      if (data.owner !== undefined) {
        sets.push('owner = @owner', 'ownerAgentId = @ownerAgentId');
        params.owner = data.owner ? this.toJson(data.owner) : null;
        params.ownerAgentId = ownerKeyOfResource(data.owner);
      }
      if (data.status !== undefined) { sets.push('status = @status'); params.status = data.status; }
      if (data.endpointSlug !== undefined) { sets.push('endpointSlug = @endpointSlug'); params.endpointSlug = data.endpointSlug; }
      if (data.totalRequests !== undefined) { sets.push('totalRequests = @totalRequests'); params.totalRequests = data.totalRequests; }
      if (data.lastError !== undefined) { sets.push('lastError = @lastError'); params.lastError = data.lastError ? this.toJson(data.lastError) : null; }
      if (data.metadata !== undefined) { sets.push('metadata = @metadata'); params.metadata = this.toJson(data.metadata); }
      if (data.updatedBy !== undefined) { sets.push('updatedBy = @updatedBy'); params.updatedBy = data.updatedBy; }
      if (data.projectId !== undefined) { sets.push('projectId = @projectId'); params.projectId = data.projectId; }

      const update = db.prepare(`UPDATE ${TABLES.mcpServers} SET ${sets.join(', ')} WHERE id = @id`);
      // In one transaction: every write moves `updatedAt` past the value it replaces (two writes within a millisecond
      // stay apart); a fenced one writes only while it is still the value that was read, compared as instants.
      const write = db.transaction((): boolean => {
        const row = db.prepare(`SELECT updatedAt FROM ${TABLES.mcpServers} WHERE id = @id`).get({ id }) as SqliteRow | undefined;
        if (!row) return false;
        if (fence && !sameInstant(row.updatedAt, fence.updatedAt)) return false;
        params.updatedAt = nextWriteTime(row.updatedAt).toISOString();
        return update.run(params).changes === 1;
      });
      return write.immediate() ? this.findMcpServerById(id) : null;
    }

    async deleteMcpServer(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      return db.prepare(`DELETE FROM ${TABLES.mcpServers} WHERE id = @id`).run({ id }).changes === 1;
    }

    async findMcpServerById(id: string): Promise<IMcpServer | null> {
      const db = this.getTenantDb();
      const row = db.prepare(`SELECT * FROM ${TABLES.mcpServers} WHERE id = @id`).get({ id }) as SqliteRow | undefined;
      return row ? this.mapMcpServerRow(row) : null;
    }

    async findMcpServerByKey(key: string, projectId?: string | null): Promise<IMcpServer | null> {
      const db = this.getTenantDb();
      const clauses: string[] = ['key = @key'];
      const params: Record<string, unknown> = { key };
      // `null` = the tenant-wide row only (rows are written `projectId ?? null`);
      // a string = that project's row; `undefined` = no project clause.
      if (projectId === null) clauses.push('projectId IS NULL');
      else if (projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = projectId; }
      const row = db.prepare(
        `SELECT * FROM ${TABLES.mcpServers} WHERE ${clauses.join(' AND ')}`,
      ).get(params) as SqliteRow | undefined;
      return row ? this.mapMcpServerRow(row) : null;
    }

    async findMcpServerByEndpointSlug(endpointSlug: string): Promise<IMcpServer | null> {
      const db = this.getTenantDb();
      const row = db.prepare(
        `SELECT * FROM ${TABLES.mcpServers} WHERE endpointSlug = @endpointSlug`,
      ).get({ endpointSlug }) as SqliteRow | undefined;
      return row ? this.mapMcpServerRow(row) : null;
    }

    async listMcpServers(filters?: {
      projectId?: string;
      status?: McpServerStatus;
      search?: string;
    } & OwnedResourceListFilter): Promise<IMcpServer[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [];
      const params: Record<string, unknown> = {};
      const owned = this.ownedResourceClause(filters, params);
      if (owned) clauses.push(owned);
      if (filters?.projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = filters.projectId; }
      if (filters?.status !== undefined) { clauses.push('status = @status'); params.status = filters.status; }
      if (filters?.search) {
        clauses.push(this.likeAny(['name', 'description', 'key'], '@search'));
        params.search = this.likePattern(filters.search);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.mcpServers} ${where} ORDER BY createdAt DESC`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapMcpServerRow(r));
    }

    // ── MCP Request Logs ─────────────────────────────────────────────

    async createMcpRequestLog(
      log: Omit<IMcpRequestLog, '_id' | 'createdAt'>,
    ): Promise<IMcpRequestLog> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.mcpRequestLogs}
        (id, tenantId, projectId, serverId, serverKey, toolName, status,
         requestPayload, responsePayload, errorMessage, latencyMs, callerTokenId,
         callerType, callerUserId, transport, sourceType, sessionId, viaServerKey,
         userId, apiTokenId, actorType, createdAt)
        VALUES (@id, @tenantId, @projectId, @serverId, @serverKey, @toolName, @status,
         @requestPayload, @responsePayload, @errorMessage, @latencyMs, @callerTokenId,
         @callerType, @callerUserId, @transport, @sourceType, @sessionId, @viaServerKey,
         @userId, @apiTokenId, @actorType, @createdAt)
      `).run({
        id,
        tenantId: log.tenantId,
        projectId: log.projectId ?? null,
        serverId: log.serverId ?? null,
        serverKey: log.serverKey,
        toolName: log.toolName,
        status: log.status,
        requestPayload: this.toJson(log.requestPayload ?? {}),
        responsePayload: this.toJson(log.responsePayload ?? {}),
        errorMessage: log.errorMessage ?? null,
        latencyMs: log.latencyMs ?? null,
        callerTokenId: log.callerTokenId ?? null,
        callerType: log.callerType ?? null,
        callerUserId: log.callerUserId ?? null,
        transport: log.transport ?? null,
        sourceType: log.sourceType ?? null,
        sessionId: log.sessionId ?? null,
        viaServerKey: log.viaServerKey ?? null,
        userId: log.userId ?? null,
        apiTokenId: log.apiTokenId ?? null,
        actorType: log.actorType ?? null,
        createdAt: now,
      });

      return { ...log, _id: id, createdAt: new Date(now) };
    }

    async listMcpRequestLogs(
      scope: McpLogServerScope,
      options?: McpRequestLogFilter & { limit?: number; skip?: number },
    ): Promise<IMcpRequestLog[]> {
      const db = this.getTenantDb();
      const params: Record<string, unknown> = {};
      const clauses: string[] = [mcpLogScopeClause(scope, params), ...mcpLogExtraSqlClauses(options, params)];
      if (options?.status) { clauses.push('status = @status'); params.status = options.status; }
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }
      if (options?.keyword?.trim()) {
        clauses.push(this.likeAny(['toolName', 'errorMessage'], '@keyword'));
        params.keyword = this.likePattern(options.keyword.trim());
      }

      const where = `WHERE ${clauses.join(' AND ')}`;
      const limit = sqlLimit(options?.limit, 50);
      const skip = clampSkip(options?.skip);
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.mcpRequestLogs} ${where} ORDER BY createdAt DESC LIMIT ${limit} OFFSET ${skip}`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapMcpRequestLogRow(r));
    }

    async listRecentMcpRequestLogs(options?: {
      projectId?: string;
      limit?: number;
      status?: string;
    }): Promise<IMcpRequestLog[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [];
      const params: Record<string, unknown> = {};
      if (options?.projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = options.projectId; }
      if (options?.status) { clauses.push('status = @status'); params.status = options.status; }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = sqlLimit(options?.limit, 50, 500);
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.mcpRequestLogs} ${where} ORDER BY createdAt DESC LIMIT ${limit}`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapMcpRequestLogRow(r));
    }

    async countMcpRequestLogs(
      scope: McpLogServerScope,
      options?: McpRequestLogFilter,
    ): Promise<number> {
      const db = this.getTenantDb();
      const params: Record<string, unknown> = {};
      const clauses: string[] = [mcpLogScopeClause(scope, params), ...mcpLogExtraSqlClauses(options, params)];

      if (options?.status) { clauses.push('status = @status'); params.status = options.status; }
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }
      if (options?.keyword?.trim()) {
        clauses.push(this.likeAny(['toolName', 'errorMessage'], '@keyword'));
        params.keyword = this.likePattern(options.keyword.trim());
      }

      const where = `WHERE ${clauses.join(' AND ')}`;
      const row = db.prepare(
        `SELECT COUNT(*) as count FROM ${TABLES.mcpRequestLogs} ${where}`,
      ).get(params) as SqliteRow | undefined;

      return (row?.count as number) ?? 0;
    }

    async summarizeMcpRequestLogsByTool(
      scope: McpLogServerScope,
      options?: { from?: Date; to?: Date },
    ): Promise<IMcpToolRequestSummary[]> {
      const db = this.getTenantDb();
      const params: Record<string, unknown> = {};
      const clauses: string[] = [mcpLogScopeClause(scope, params)];
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }
      const blocked = mcpOutcomeSqlCondition('blocked', params);
      const rateLimited = mcpOutcomeSqlCondition('rate_limited', params);
      const errors = mcpOutcomeSqlCondition('error', params);
      const rows = db.prepare(`
        SELECT toolName,
          COUNT(*) as calls,
          SUM(CASE WHEN ${errors} THEN 1 ELSE 0 END) as errors,
          SUM(CASE WHEN ${blocked} THEN 1 ELSE 0 END) as blocked,
          SUM(CASE WHEN ${rateLimited} THEN 1 ELSE 0 END) as rateLimited,
          AVG(latencyMs) as avgLatencyMs
        FROM ${TABLES.mcpRequestLogs} WHERE ${clauses.join(' AND ')}
        GROUP BY toolName ORDER BY calls DESC
      `).all(params) as SqliteRow[];
      return rows.filter((r) => r.toolName).map((r) => ({
        toolName: r.toolName as string,
        calls: Number(r.calls ?? 0),
        errors: Number(r.errors ?? 0),
        blocked: Number(r.blocked ?? 0),
        rateLimited: Number(r.rateLimited ?? 0),
        avgLatencyMs: r.avgLatencyMs == null ? null : Number(r.avgLatencyMs),
      }));
    }

    async aggregateMcpRequestLogs(
      scope: McpLogServerScope,
      options?: { from?: Date; to?: Date; groupBy?: 'hour' | 'day' | 'month' },
    ): Promise<IMcpRequestAggregate> {
      const db = this.getTenantDb();
      const params: Record<string, unknown> = {};
      const clauses: string[] = [mcpLogScopeClause(scope, params)];
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }
      const where = `WHERE ${clauses.join(' AND ')}`;

      const totalsRow = db.prepare(`
        SELECT
          COUNT(*) as totalRequests,
          SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as successCount,
          SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errorCount,
          AVG(latencyMs) as avgLatencyMs
        FROM ${TABLES.mcpRequestLogs} ${where}
      `).get(params) as SqliteRow;

      // Tool breakdown
      const toolRows = db.prepare(`
        SELECT toolName, COUNT(*) as cnt
        FROM ${TABLES.mcpRequestLogs} ${where}
        GROUP BY toolName
      `).all(params) as SqliteRow[];

      const toolBreakdown: Record<string, number> = {};
      for (const t of toolRows) {
        if (t.toolName) toolBreakdown[t.toolName as string] = t.cnt as number;
      }

      // Timeseries
      const groupBy = options?.groupBy || 'day';
      let dateFormat: string;
      if (groupBy === 'hour') dateFormat = '%Y-%m-%dT%H:00';
      else if (groupBy === 'month') dateFormat = '%Y-%m';
      else dateFormat = '%Y-%m-%d';

      const tsRows = db.prepare(`
        SELECT strftime('${dateFormat}', createdAt) as period,
          COUNT(*) as total,
          SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) as success,
          SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors
        FROM ${TABLES.mcpRequestLogs} ${where}
        GROUP BY period ORDER BY period ASC
      `).all(params) as SqliteRow[];

      const timeseries = tsRows.map((r) => ({
        period: r.period as string,
        total: r.total as number,
        success: r.success as number,
        errors: r.errors as number,
      }));

      return {
        serverKey: scope.serverKey,
        totalRequests: (totalsRow?.totalRequests as number) ?? 0,
        successCount: (totalsRow?.successCount as number) ?? 0,
        errorCount: (totalsRow?.errorCount as number) ?? 0,
        avgLatencyMs: (totalsRow?.avgLatencyMs as number) ?? null,
        toolBreakdown,
        timeseries,
      };
    }

    // ── MCP Audit Logs ───────────────────────────────────────────────

    async createMcpAuditLog(
      log: Omit<IMcpAuditLog, '_id' | 'createdAt'>,
    ): Promise<IMcpAuditLog> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.mcpAuditLogs}
        (id, tenantId, projectId, serverId, serverKey, action, changes,
         performedBy, ipAddress, userAgent, metadata, createdAt)
        VALUES (@id, @tenantId, @projectId, @serverId, @serverKey, @action, @changes,
         @performedBy, @ipAddress, @userAgent, @metadata, @createdAt)
      `).run({
        id,
        tenantId: log.tenantId,
        projectId: log.projectId ?? null,
        serverId: log.serverId ?? null,
        serverKey: log.serverKey,
        action: log.action,
        changes: log.changes ? this.toJson(log.changes) : null,
        performedBy: log.performedBy,
        ipAddress: log.ipAddress ?? null,
        userAgent: log.userAgent ?? null,
        metadata: this.toJson(log.metadata ?? {}),
        createdAt: now,
      });

      return { ...log, _id: id, createdAt: new Date(now) };
    }

    async listMcpAuditLogs(options?: {
      projectId?: string | null;
      serverKey?: string;
      action?: string;
      limit?: number;
      skip?: number;
    }): Promise<IMcpAuditLog[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [];
      const params: Record<string, unknown> = {};
      if (options?.projectId === null) clauses.push('projectId IS NULL');
      else if (options?.projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = options.projectId; }
      if (options?.serverKey) { clauses.push('serverKey = @serverKey'); params.serverKey = options.serverKey; }
      if (options?.action) { clauses.push('action = @action'); params.action = options.action; }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const limit = sqlLimit(options?.limit, 50, 500);
      const skip = clampSkip(options?.skip);
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.mcpAuditLogs} ${where} ORDER BY createdAt DESC LIMIT ${limit} OFFSET ${skip}`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapMcpAuditLogRow(r));
    }

    // ── Row mappers ──────────────────────────────────────────────────

    protected mapMcpServerRow(r: SqliteRow): IMcpServer {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: r.projectId as string | undefined,
        key: r.key as string,
        name: r.name as string,
        description: r.description as string | undefined,
        sourceType: (r.sourceType as IMcpServer['sourceType']) ?? 'openapi',
        openApiSpec: (r.openApiSpec as string) || undefined,
        remoteConfig: r.remoteConfig ? this.parseJson(r.remoteConfig, undefined) : undefined,
        stdioConfig: r.stdioConfig ? this.parseJson(r.stdioConfig, undefined) : undefined,
        tools: this.parseJson(r.tools, []),
        toolsDiscoveredAt: r.toolsDiscoveredAt ? this.toDate(r.toolsDiscoveredAt) : undefined,
        upstreamBaseUrl: (r.upstreamBaseUrl as string) || undefined,
        upstreamAuth: this.parseJson(r.upstreamAuth, { type: 'none' }),
        exposure: r.exposure ? this.parseJson(r.exposure, undefined) : undefined,
        guardrail: r.guardrail ? this.parseJson(r.guardrail, undefined) : undefined,
        // A list that no longer parses admits nobody rather than everybody.
        access: r.access ? this.parseJson(r.access, { mode: 'selected', userIds: [], groupIds: [] }) : undefined,
        // The owner key (an agent's id, or `person:<userId>`) read back as the owner it stands for.
        ...(resourceOwnerOfKey(r.ownerAgentId) ? { owner: resourceOwnerOfKey(r.ownerAgentId) } : {}),
        status: r.status as IMcpServer['status'],
        endpointSlug: r.endpointSlug as string,
        totalRequests: (r.totalRequests as number) ?? 0,
        lastError: r.lastError ? this.parseJson(r.lastError, null) : null,
        metadata: this.parseJson(r.metadata, {}),
        createdBy: r.createdBy as string,
        updatedBy: r.updatedBy as string | undefined,
        createdAt: this.toDate(r.createdAt),
        updatedAt: this.toDate(r.updatedAt),
      };
    }

    protected mapMcpRequestLogRow(r: SqliteRow): IMcpRequestLog {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: r.projectId as string | undefined,
        serverId: (r.serverId as string | null) ?? undefined,
        serverKey: r.serverKey as string,
        toolName: r.toolName as string,
        status: r.status as IMcpRequestLog['status'],
        // Retention redaction clears a payload to NULL: it reads back absent, as on MongoDB, not as `{}`.
        requestPayload: r.requestPayload == null ? undefined : this.parseJson(r.requestPayload, {}),
        responsePayload: r.responsePayload == null ? undefined : this.parseJson(r.responsePayload, {}),
        errorMessage: r.errorMessage as string | undefined,
        latencyMs: r.latencyMs as number | undefined,
        callerTokenId: r.callerTokenId as string | undefined,
        callerType: (r.callerType as IMcpRequestLog['callerType'] | null) ?? undefined,
        callerUserId: (r.callerUserId as string | null) ?? undefined,
        transport: (r.transport as IMcpRequestLog['transport'] | null) ?? undefined,
        sourceType: (r.sourceType as IMcpRequestLog['sourceType'] | null) ?? undefined,
        sessionId: (r.sessionId as string | null) ?? undefined,
        viaServerKey: (r.viaServerKey as string | null) ?? undefined,
        userId: (r.userId as string | null) ?? undefined,
        apiTokenId: (r.apiTokenId as string | null) ?? undefined,
        actorType: (r.actorType as IMcpRequestLog['actorType'] | null) ?? undefined,
        createdAt: this.toDate(r.createdAt),
      };
    }

    protected mapMcpAuditLogRow(r: SqliteRow): IMcpAuditLog {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: r.projectId as string | undefined,
        serverId: r.serverId as string | undefined,
        serverKey: r.serverKey as string,
        action: r.action as IMcpAuditLog['action'],
        changes: r.changes ? this.parseJson(r.changes, undefined) : undefined,
        performedBy: r.performedBy as string,
        ipAddress: r.ipAddress as string | undefined,
        userAgent: r.userAgent as string | undefined,
        metadata: this.parseJson(r.metadata, {}),
        createdAt: this.toDate(r.createdAt),
      };
    }
  };
}
