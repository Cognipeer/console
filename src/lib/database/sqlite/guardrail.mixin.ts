/**
 * SQLite Provider – Guardrail operations mixin
 *
 * Includes guardrail CRUD, evaluation logs listing, and aggregation.
 */

import type {
  IGuardrail,
  IGuardrailEvaluationLog,
  IGuardrailWordList,
  GuardrailType,
  GuardrailHooksConfig,
  GuardrailMode,
} from '../provider.interface';
import type { Constructor, SqliteRow } from './types';
import { SQLiteProviderBase, TABLES } from './base';

import { clampSkip, sqlLimit } from '../provider/paging';
import { readFindings } from '@/lib/shared/guardrailFindingShells';
import type { GuardrailDecisionTotals, GuardrailEvaluationMetrics, GuardrailEvaluationMetricsQuery } from '../provider/alertMetrics';

export function GuardrailMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class GuardrailOps extends Base {
    /** Pass/fail and latency totals of the evaluation log over the window (alert metrics). */
    async getGuardrailEvaluationMetrics(query: GuardrailEvaluationMetricsQuery): Promise<GuardrailEvaluationMetrics> {
      const { where, params } = this.guardrailAlertWhere(query, []);
      const row = this.getTenantDb().prepare(`
        SELECT COUNT(*) AS total,
               SUM(CASE WHEN passed = 0 THEN 1 ELSE 0 END) AS failed,
               AVG(latencyMs) AS avgLatency,
               COUNT(latencyMs) AS latencyCount
        FROM ${TABLES.guardrailEvalLogs} ${where}
      `).get(params) as { total: number; failed: number | null; avgLatency: number | null; latencyCount: number } | undefined;
      return {
        total: row?.total ?? 0,
        failed: row?.failed ?? 0,
        avgLatencyMs: row?.avgLatency ?? null,
        latencyCount: row?.latencyCount ?? 0,
      };
    }

    /**
     * Verdict totals of the hook plane over the window (alert metrics). Only rows
     * with a decision count: older rows have none and would dilute a block rate.
     * A tenant DB without the `decision` column reads as no decisions.
     */
    async getGuardrailDecisionTotals(query: GuardrailEvaluationMetricsQuery): Promise<GuardrailDecisionTotals> {
      const { where, params } = this.guardrailAlertWhere(query, ['decision IS NOT NULL']);
      try {
        const row = this.getTenantDb().prepare(`
          SELECT COUNT(*) AS total,
                 SUM(CASE WHEN decision = 'block' THEN 1 ELSE 0 END) AS blocked,
                 SUM(CASE WHEN decision = 'require_approval' THEN 1 ELSE 0 END) AS approvals,
                 SUM(COALESCE(riskScore, 0)) AS riskSum
          FROM ${TABLES.guardrailEvalLogs} ${where}
        `).get(params) as { total: number; blocked: number | null; approvals: number | null; riskSum: number | null } | undefined;
        return {
          total: row?.total ?? 0,
          blocked: row?.blocked ?? 0,
          approvals: row?.approvals ?? 0,
          riskSum: row?.riskSum ?? 0,
        };
      } catch {
        return { total: 0, blocked: 0, approvals: 0, riskSum: 0 };
      }
    }

    private guardrailAlertWhere(query: GuardrailEvaluationMetricsQuery, extra: string[]) {
      const clauses = ['tenantId = @tenantId', 'createdAt >= @from', 'createdAt <= @to', ...extra];
      const params: Record<string, unknown> = {
        tenantId: query.tenantId,
        from: query.from.toISOString(),
        to: query.to.toISOString(),
      };
      if (query.projectId) { clauses.push('projectId = @projectId'); params.projectId = query.projectId; }
      if (query.guardrailKey) { clauses.push('guardrailKey = @guardrailKey'); params.guardrailKey = query.guardrailKey; }
      return { where: `WHERE ${clauses.join(' AND ')}`, params };
    }

    // ── Guardrail CRUD ───────────────────────────────────────────────

    async createGuardrail(
      guardrail: Omit<IGuardrail, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IGuardrail> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.guardrails}
        (id, tenantId, projectId, key, name, description, type, action, enabled, failMode,
          target, modelKey, metadata, hooks, hooksVersion, mode,
          createdBy, updatedBy, createdAt, updatedAt)
        VALUES (@id, @tenantId, @projectId, @key, @name, @description, @type, @action, @enabled, @failMode,
          @target, @modelKey, @metadata, @hooks, @hooksVersion, @mode,
          @createdBy, @updatedBy, @createdAt, @updatedAt)
      `).run({
        id,
        tenantId: guardrail.tenantId,
        projectId: guardrail.projectId ?? null,
        key: guardrail.key,
        name: guardrail.name,
        description: guardrail.description ?? null,
        type: guardrail.type,
        action: guardrail.action,
        enabled: this.toBoolInt(guardrail.enabled),
        failMode: guardrail.failMode ?? 'open',
        target: guardrail.target,
        modelKey: guardrail.modelKey ?? null,
        metadata: this.toJson(guardrail.metadata ?? {}),
        // '{}' rather than NULL keeps the column shape identical to the CREATE
        // TABLE default; both read back as "no config" (see mapGuardrailRow).
        hooks: this.toJson(guardrail.hooks ?? {}),
        hooksVersion: guardrail.hooksVersion ?? 0,
        // Absent `mode` derives from `enabled`, exactly as the row mapper does,
        // so a create and a subsequent read agree without a second write.
        mode: guardrail.mode ?? (guardrail.enabled ? 'enforce' : 'disabled'),
        createdBy: guardrail.createdBy,
        updatedBy: guardrail.updatedBy ?? null,
        createdAt: now,
        updatedAt: now,
      });

      return { ...guardrail, _id: id, createdAt: new Date(now), updatedAt: new Date(now) };
    }

    async updateGuardrail(
      id: string,
      data: Partial<Omit<IGuardrail, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IGuardrail | null> {
      const db = this.getTenantDb();
      const now = this.now();
      const sets: string[] = ['updatedAt = @updatedAt'];
      const params: Record<string, unknown> = { id, updatedAt: now };

      if (data.name !== undefined) { sets.push('name = @name'); params.name = data.name; }
      if (data.description !== undefined) { sets.push('description = @description'); params.description = data.description; }
      if (data.type !== undefined) { sets.push('type = @type'); params.type = data.type; }
      if (data.target !== undefined) { sets.push('target = @target'); params.target = data.target; }
      if (data.action !== undefined) { sets.push('action = @action'); params.action = data.action; }
      if (data.enabled !== undefined) { sets.push('enabled = @enabled'); params.enabled = this.toBoolInt(data.enabled); }
      if (data.failMode !== undefined) { sets.push('failMode = @failMode'); params.failMode = data.failMode; }
      if (data.modelKey !== undefined) { sets.push('modelKey = @modelKey'); params.modelKey = data.modelKey; }
      if (data.metadata !== undefined) { sets.push('metadata = @metadata'); params.metadata = this.toJson(data.metadata); }
      if (data.hooks !== undefined) { sets.push('hooks = @hooks'); params.hooks = this.toJson(data.hooks); }
      if (data.hooksVersion !== undefined) { sets.push('hooksVersion = @hooksVersion'); params.hooksVersion = data.hooksVersion; }
      if (data.mode !== undefined) { sets.push('mode = @mode'); params.mode = data.mode; }
      if (data.updatedBy !== undefined) { sets.push('updatedBy = @updatedBy'); params.updatedBy = data.updatedBy; }
      if (data.projectId !== undefined) { sets.push('projectId = @projectId'); params.projectId = data.projectId; }

      db.prepare(`UPDATE ${TABLES.guardrails} SET ${sets.join(', ')} WHERE id = @id`).run(params);
      return this.findGuardrailById(id);
    }

    async deleteGuardrail(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      return db.prepare(`DELETE FROM ${TABLES.guardrails} WHERE id = @id`).run({ id }).changes === 1;
    }

    async findGuardrailById(id: string): Promise<IGuardrail | null> {
      const db = this.getTenantDb();
      const row = db.prepare(`SELECT * FROM ${TABLES.guardrails} WHERE id = @id`).get({ id }) as SqliteRow | undefined;
      return row ? this.mapGuardrailRow(row) : null;
    }

    async findGuardrailByKey(key: string, projectId?: string | null): Promise<IGuardrail | null> {
      const db = this.getTenantDb();
      const clauses: string[] = ['key = @key'];
      const params: Record<string, unknown> = { key };
      // `null` = the tenant-wide row ONLY. `createGuardrail` writes
      // `projectId ?? null`, so `IS NULL` is exactly the set of rows no project
      // owns; a bound `= @projectId` with a null parameter would match nothing.
      if (projectId === null) clauses.push('projectId IS NULL');
      else if (projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = projectId; }
      const row = db.prepare(
        `SELECT * FROM ${TABLES.guardrails} WHERE ${clauses.join(' AND ')}`,
      ).get(params) as SqliteRow | undefined;
      return row ? this.mapGuardrailRow(row) : null;
    }

    async listGuardrails(filters?: {
      projectId?: string;
      type?: GuardrailType;
      enabled?: boolean;
      search?: string;
    }): Promise<IGuardrail[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [];
      const params: Record<string, unknown> = {};
      if (filters?.projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = filters.projectId; }
      if (filters?.type !== undefined) { clauses.push('type = @type'); params.type = filters.type; }
      if (filters?.enabled !== undefined) { clauses.push('enabled = @enabled'); params.enabled = this.toBoolInt(filters.enabled); }
      if (filters?.search) {
        clauses.push(this.likeAny(['name', 'description', 'key'], '@search'));
        params.search = this.likePattern(filters.search);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.guardrails} ${where} ORDER BY createdAt DESC`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapGuardrailRow(r));
    }

    // ── Guardrail word lists ─────────────────────────────────────────

    async createGuardrailWordList(
      list: Omit<IGuardrailWordList, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IGuardrailWordList> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();
      db.prepare(`
        INSERT INTO ${TABLES.guardrailWordLists}
        (id, tenantId, projectId, key, name, description, language, words, createdBy, updatedBy, createdAt, updatedAt)
        VALUES (@id, @tenantId, @projectId, @key, @name, @description, @language, @words, @createdBy, @updatedBy, @createdAt, @updatedAt)
      `).run({
        id,
        tenantId: list.tenantId,
        projectId: list.projectId ?? null,
        key: list.key,
        name: list.name,
        description: list.description ?? null,
        language: list.language ?? null,
        words: this.toJson(list.words ?? []),
        createdBy: list.createdBy,
        updatedBy: list.updatedBy ?? null,
        createdAt: now,
        updatedAt: now,
      });
      return { ...list, _id: id, createdAt: new Date(now), updatedAt: new Date(now) };
    }

    async updateGuardrailWordList(
      id: string,
      data: Partial<Omit<IGuardrailWordList, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IGuardrailWordList | null> {
      const db = this.getTenantDb();
      const sets: string[] = ['updatedAt = @updatedAt'];
      const params: Record<string, unknown> = { id, updatedAt: this.now() };

      if (data.name !== undefined) { sets.push('name = @name'); params.name = data.name; }
      if (data.description !== undefined) { sets.push('description = @description'); params.description = data.description; }
      if (data.language !== undefined) { sets.push('language = @language'); params.language = data.language; }
      if (data.words !== undefined) { sets.push('words = @words'); params.words = this.toJson(data.words); }
      if (data.updatedBy !== undefined) { sets.push('updatedBy = @updatedBy'); params.updatedBy = data.updatedBy; }
      if (data.projectId !== undefined) { sets.push('projectId = @projectId'); params.projectId = data.projectId; }

      db.prepare(`UPDATE ${TABLES.guardrailWordLists} SET ${sets.join(', ')} WHERE id = @id`).run(params);
      return this.findGuardrailWordListById(id);
    }

    async deleteGuardrailWordList(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      return db.prepare(`DELETE FROM ${TABLES.guardrailWordLists} WHERE id = @id`).run({ id }).changes === 1;
    }

    async findGuardrailWordListById(id: string): Promise<IGuardrailWordList | null> {
      const db = this.getTenantDb();
      const row = db.prepare(`SELECT * FROM ${TABLES.guardrailWordLists} WHERE id = @id`).get({ id }) as SqliteRow | undefined;
      return row ? this.mapWordListRow(row) : null;
    }

    async findGuardrailWordListByKey(key: string, projectId?: string | null): Promise<IGuardrailWordList | null> {
      const db = this.getTenantDb();
      const clauses: string[] = ['key = @key'];
      const params: Record<string, unknown> = { key };
      // Same three-way contract as findGuardrailByKey: null = tenant-wide only.
      if (projectId === null) clauses.push('projectId IS NULL');
      else if (projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = projectId; }
      const row = db.prepare(
        `SELECT * FROM ${TABLES.guardrailWordLists} WHERE ${clauses.join(' AND ')}`,
      ).get(params) as SqliteRow | undefined;
      return row ? this.mapWordListRow(row) : null;
    }

    async listGuardrailWordLists(filters?: {
      projectId?: string;
      search?: string;
    }): Promise<IGuardrailWordList[]> {
      const db = this.getTenantDb();
      const clauses: string[] = [];
      const params: Record<string, unknown> = {};
      if (filters?.projectId !== undefined) { clauses.push('projectId = @projectId'); params.projectId = filters.projectId; }
      if (filters?.search) {
        clauses.push(this.likeAny(['name', 'description', 'key'], '@search'));
        params.search = this.likePattern(filters.search);
      }
      const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.guardrailWordLists} ${where} ORDER BY createdAt DESC`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapWordListRow(r));
    }

    protected mapWordListRow(r: SqliteRow): IGuardrailWordList {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: (r.projectId as string | null) ?? undefined,
        key: r.key as string,
        name: r.name as string,
        description: (r.description as string | null) ?? undefined,
        language: (r.language as string | null) ?? undefined,
        words: this.parseJson(r.words, []),
        createdBy: r.createdBy as string,
        updatedBy: (r.updatedBy as string | null) ?? undefined,
        createdAt: this.toDate(r.createdAt),
        updatedAt: this.toDate(r.updatedAt),
      };
    }

    // ── Guardrail evaluation logs ────────────────────────────────────

    async createGuardrailEvaluationLog(
      log: Omit<IGuardrailEvaluationLog, '_id' | 'createdAt'>,
    ): Promise<void> {
      const db = this.getTenantDb();
      db.prepare(`
        INSERT INTO ${TABLES.guardrailEvalLogs}
        (id, tenantId, projectId, guardrailId, guardrailKey, guardrailName, guardrailType,
          target, action, passed, findings, inputText, latencyMs, source, requestId, message,
          userId, apiTokenId, actorType, hook, decision, riskScore, agentKey, createdAt)
        VALUES (@id, @tenantId, @projectId, @guardrailId, @guardrailKey, @guardrailName, @guardrailType,
          @target, @action, @passed, @findings, @inputText, @latencyMs, @source, @requestId, @message,
          @userId, @apiTokenId, @actorType, @hook, @decision, @riskScore, @agentKey, @createdAt)
      `).run({
        id: this.newId(),
        tenantId: log.tenantId,
        projectId: log.projectId ?? null,
        guardrailId: log.guardrailId,
        guardrailKey: log.guardrailKey,
        guardrailName: log.guardrailName,
        guardrailType: log.guardrailType,
        target: log.target,
        action: log.action,
        passed: this.toBoolInt(log.passed),
        findings: this.toJson(log.findings ?? []),
        inputText: log.inputText ?? null,
        latencyMs: log.latencyMs ?? null,
        source: log.source ?? null,
        requestId: log.requestId ?? null,
        message: log.message ?? null,
        userId: log.userId ?? null,
        apiTokenId: log.apiTokenId ?? null,
        actorType: log.actorType ?? null,
        hook: log.hook ?? null,
        decision: log.decision ?? null,
        riskScore: log.riskScore ?? null,
        agentKey: log.agentKey ?? null,
        createdAt: this.now(),
      });
    }

    async listGuardrailEvaluationLogs(
      guardrailId: string,
      options?: { limit?: number; skip?: number; from?: Date; to?: Date; passed?: boolean },
    ) {
      const db = this.getTenantDb();
      const clauses: string[] = ['guardrailId = @guardrailId'];
      const params: Record<string, unknown> = { guardrailId };
      if (options?.passed !== undefined) { clauses.push('passed = @passed'); params.passed = this.toBoolInt(options.passed); }
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }

      const where = `WHERE ${clauses.join(' AND ')}`;
      const limit = sqlLimit(options?.limit, 50);
      const skip = clampSkip(options?.skip);
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.guardrailEvalLogs} ${where} ORDER BY createdAt DESC LIMIT ${limit} OFFSET ${skip}`,
      ).all(params) as SqliteRow[];
      return rows.map((r) => this.mapEvalRow(r));
    }

    async aggregateGuardrailEvaluations(
      guardrailId: string,
      options?: { from?: Date; to?: Date; groupBy?: 'hour' | 'day' | 'month' },
    ) {
      const db = this.getTenantDb();
      const clauses: string[] = ['guardrailId = @guardrailId'];
      const params: Record<string, unknown> = { guardrailId };
      if (options?.from) { clauses.push('createdAt >= @from'); params.from = options.from.toISOString(); }
      if (options?.to) { clauses.push('createdAt <= @to'); params.to = options.to.toISOString(); }
      const where = `WHERE ${clauses.join(' AND ')}`;

      // Totals
      const totalsRow = db.prepare(`
        SELECT
          COUNT(*) as totalEvaluations,
          SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) as passedCount,
          SUM(CASE WHEN passed = 0 THEN 1 ELSE 0 END) as failedCount,
          AVG(latencyMs) as avgLatencyMs
        FROM ${TABLES.guardrailEvalLogs} ${where}
      `).get(params) as SqliteRow;

      const totalEvaluations = (totalsRow.totalEvaluations as number) || 0;
      const passedCount = (totalsRow.passedCount as number) || 0;
      const failedCount = (totalsRow.failedCount as number) || 0;
      const avgLatencyMs = totalsRow.avgLatencyMs as number | null;

      // Findings aggregation – parse JSON findings from EVERY log, not only
      // failed ones. `passed` means "no blocking finding", so redact/warn
      // verdicts are logged passed=true WITH findings; filtering on
      // passed = 0 made every redaction invisible in the stats.
      // A row whose content retention removed counts through the shells it kept.
      const findingRows = db.prepare(
        `SELECT findings, findingShells FROM ${TABLES.guardrailEvalLogs} ${where}`,
      ).all(params) as SqliteRow[];

      const findingsByType: Record<string, number> = {};
      const findingsBySeverity: Record<string, number> = {};
      for (const row of findingRows) {
        const findings = this.evalFindings<{ type?: string; severity?: string }>(row);
        for (const f of findings) {
          if (f.type) findingsByType[f.type] = (findingsByType[f.type] || 0) + 1;
          if (f.severity) findingsBySeverity[f.severity] = (findingsBySeverity[f.severity] || 0) + 1;
        }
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
          SUM(CASE WHEN passed = 1 THEN 1 ELSE 0 END) as passed,
          SUM(CASE WHEN passed = 0 THEN 1 ELSE 0 END) as failed
        FROM ${TABLES.guardrailEvalLogs} ${where}
        GROUP BY period ORDER BY period ASC
      `).all(params) as SqliteRow[];

      const timeseries = tsRows.map((r) => ({
        period: r.period as string,
        total: r.total as number,
        passed: r.passed as number,
        failed: r.failed as number,
      }));

      return {
        guardrailId,
        totalEvaluations,
        passedCount,
        failedCount,
        passRate: totalEvaluations > 0 ? Math.round((passedCount / totalEvaluations) * 100) : 0,
        avgLatencyMs,
        findingsByType,
        findingsBySeverity,
        timeseries,
      };
    }

    // ── Row mappers ──────────────────────────────────────────────────

    protected mapGuardrailRow(r: SqliteRow): IGuardrail {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: r.projectId as string | undefined,
        key: r.key as string,
        name: r.name as string,
        description: r.description as string | undefined,
        type: r.type as IGuardrail['type'],
        target: r.target as IGuardrail['target'],
        action: r.action as IGuardrail['action'],
        enabled: this.fromBoolInt(r.enabled),
        failMode: (r.failMode as IGuardrail['failMode']) ?? 'open',
        modelKey: r.modelKey as string | undefined,
        metadata: this.parseJson(r.metadata, {}),
        // An absent column (pre-migration row) or the '{}' default MUST come
        // back as undefined, not {}: the two are different states, and an
        // authored-but-empty config is a guardrail that runs NOTHING.
        // The policy array being an array is the only structural marker of a
        // real one — under EITHER spelling, because a row written before the
        // `check` -> `policy` rename stores it as `checks`, and calling that
        // "no config" would make every guardrail authored before the rename
        // read back with zero policies. Re-spelling happens downstream, in
        // `normalizeHooksConfig`; this file may not import from services, and
        // only needs to decide that a config is THERE.
        hooks: ((): GuardrailHooksConfig | undefined => {
          // `parsed` can be a literal null: toJson(undefined) stores the string
          // "null", so the truthiness check is not redundant here.
          const parsed = this.parseJson<Partial<GuardrailHooksConfig> | null>(r.hooks, {});
          if (!parsed) return undefined;
          const stored = parsed as { policies?: unknown; checks?: unknown };
          return Array.isArray(stored.policies) || Array.isArray(stored.checks)
            ? (parsed as GuardrailHooksConfig)
            : undefined;
        })(),
        hooksVersion: (r.hooksVersion as number | null) ?? 0,
        // Same derivation as createGuardrail, for rows written before the
        // column existed (SQLite backfills the DEFAULT, but a NULL can still
        // arrive from a hand-edited DB).
        mode: (r.mode as GuardrailMode | null) ?? (this.fromBoolInt(r.enabled) ? 'enforce' : 'disabled'),
        createdBy: r.createdBy as string,
        updatedBy: r.updatedBy as string | undefined,
        createdAt: this.toDate(r.createdAt),
        updatedAt: this.toDate(r.updatedAt),
      };
    }

    /** A row's findings, or the shells retention kept once it cleared them (../../shared/guardrailFindingShells). */
    protected evalFindings<T = IGuardrailEvaluationLog['findings'][number]>(r: SqliteRow): T[] {
      const stored = r.findings == null ? null : this.parseJson<T[]>(r.findings, []);
      return readFindings<T>(stored, r.findingShells == null ? null : this.parseJson<unknown>(r.findingShells, null));
    }

    protected mapEvalRow(r: SqliteRow): IGuardrailEvaluationLog {
      return {
        _id: r.id as string,
        tenantId: r.tenantId as string,
        projectId: r.projectId as string | undefined,
        guardrailId: r.guardrailId as string,
        guardrailKey: r.guardrailKey as string,
        guardrailName: r.guardrailName as string,
        guardrailType: r.guardrailType as string,
        target: r.target as string,
        action: r.action as string,
        passed: this.fromBoolInt(r.passed),
        findings: this.evalFindings(r),
        inputText: r.inputText as string | undefined,
        latencyMs: r.latencyMs as number | undefined,
        source: r.source as string | undefined,
        requestId: r.requestId as string | undefined,
        message: r.message as string | undefined,
        userId: (r.userId as string | null) ?? undefined,
        apiTokenId: (r.apiTokenId as string | null) ?? undefined,
        actorType: (r.actorType as IGuardrailEvaluationLog['actorType'] | null) ?? undefined,
        // Without these three the columns are write-only — the hook plane's
        // whole audit trail would exist in the table and nowhere in the API.
        hook: (r.hook as string | null) ?? undefined,
        decision: (r.decision as string | null) ?? undefined,
        riskScore: (r.riskScore as number | null) ?? undefined,
        agentKey: (r.agentKey as string | null) ?? undefined,
        createdAt: this.toDate(r.createdAt),
      } as IGuardrailEvaluationLog;
    }
  };
}
