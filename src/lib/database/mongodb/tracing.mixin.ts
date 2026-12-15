/**
 * MongoDB Provider – Agent Tracing operations mixin
 *
 * Includes sessions, events, and thread management.
 */

import { ObjectId } from 'mongodb';
import {
  AGENT_TRACING_DAILY_COUNTERS,
  type AgentTracingDailyQuery,
  type AgentTracingSessionEventDelta,
  type AgentTracingSessionRollupFields,
  type IAgentTracingDailyGroup,
  type IAgentTracingDailyRow,
  type IAgentTracingDashboardAggregate,
  type IAgentTracingSession,
  type IAgentTracingEvent,
} from '../provider.interface';
import { agentTracingDailyGroupFields, dayAfter, toAgentTracingDailyGroup } from '../provider/agentTracingDailySql';
import type { Constructor } from './types';
import { MongoDBProviderBase, COLLECTIONS, logger } from './base';
import { ensureTenantCollectionsIndexes } from './indexManifest';
import { isTruncatedFinishReason, normalizeFinishReason } from '@/lib/shared/finishReason';

type Projection = Record<string, 0 | 1>;

const asksFor = (key: string, field: string) => key === field || key.startsWith(`${field}.`);

/**
 * Whether MongoDB reads a projection as an inclusion: decided by the fields other than `_id`, which may be
 * included in an exclusion projection and excluded in an inclusion one. Only `_id` named: its own value decides.
 */
function isInclusion(projection: Projection): boolean {
  const fields = Object.entries(projection).filter(([key]) => key !== '_id');
  if (fields.length === 0) return projection._id === 1;
  return fields.some(([, value]) => value === 1);
}

/**
 * What a step keeps when retention removes its content: the redaction stores `sectionShells` and `errorType`
 * (../../shared/tracingSectionShells) and unsets `sections`, `metadata` and `error`. An inclusion projection that
 * includes sections (or a part of them) also gets the shells; one that includes the error, the error type. An
 * exclusion projection already returns both kept fields unless it names them.
 */
function withKeptShapeProjection(projection: Projection | undefined): Projection | undefined {
  if (!projection || !isInclusion(projection)) return projection;
  const included = Object.keys(projection).filter((key) => projection[key] === 1);
  return {
    ...projection,
    ...(included.some((key) => asksFor(key, 'sections')) ? { sectionShells: 1 } : {}),
    ...(included.some((key) => asksFor(key, 'error')) ? { errorType: 1 } : {}),
  };
}

/** `projectValue`'s result for a value an inclusion path cannot reach: the field is left out. */
const OMIT = Symbol('omit');

/**
 * The part of a field's value a projection's dotted paths below that field select, the way MongoDB applies them:
 * through arrays element by element. Under an inclusion, a value that is not a document, with path left to follow,
 * is left out (dropped from an array, omitted from its parent). `include` = an inclusion projection (keep only
 * these paths), otherwise an exclusion one (remove them).
 */
function projectValue(value: unknown, paths: string[][], include: boolean): unknown {
  if (paths.length === 0) return value;
  if (Array.isArray(value)) {
    return value.map((item) => projectValue(item, paths, include)).filter((item) => item !== OMIT);
  }
  if (value === null || typeof value !== 'object') return include ? OMIT : value;
  const source = value as Record<string, unknown>;
  const heads = new Map<string, string[][]>();
  for (const [head, ...rest] of paths) heads.set(head, [...(heads.get(head) ?? []), rest]);
  const out: Record<string, unknown> = include ? {} : { ...source };
  for (const [head, rest] of heads) {
    if (!(head in source)) continue;
    const whole = rest.some((path) => path.length === 0);
    if (include) {
      const kept = whole ? source[head] : projectValue(source[head], rest, true);
      if (kept !== OMIT) out[head] = kept;
    } else if (whole) {
      delete out[head];
    } else {
      out[head] = projectValue(source[head], rest, false);
    }
  }
  return out;
}

/** A kept value rebuilt for `field`, cut to what the caller's projection asked of that field. */
function projectKept(field: string, value: unknown, projection: Projection | undefined): unknown {
  if (!projection) return value;
  const include = isInclusion(projection);
  if (include && projection[field] === 1) return value;
  const paths = Object.entries(projection)
    .filter(([key, v]) => key.startsWith(`${field}.`) && v === (include ? 1 : 0))
    .map(([key]) => key.slice(field.length + 1).split('.'));
  const projected = projectValue(value, paths, include);
  return projected === OMIT ? undefined : projected;
}

/**
 * A redacted step reads as its shells (sections) and error type (error), cut to the caller's projection as the
 * stored fields would have been; the two kept fields stay internal.
 */
function withKeptShape<T extends IAgentTracingEvent>(event: T, projection?: Projection): T {
  const { sectionShells, errorType, ...rest } = event as T & { sectionShells?: unknown; errorType?: unknown };
  const out = rest as T;
  if (out.sections == null && Array.isArray(sectionShells) && projection?.sections !== 0) {
    const sections = projectKept('sections', sectionShells, projection);
    if (sections !== undefined) out.sections = sections as IAgentTracingEvent['sections'];
  }
  if (out.error == null && typeof errorType === 'string' && projection?.error !== 0) {
    const error = projectKept('error', { type: errorType }, projection);
    if (error !== undefined) out.error = error as IAgentTracingEvent['error'];
  }
  return out;
}

export function TracingMixin<TBase extends Constructor<MongoDBProviderBase>>(Base: TBase) {
  return class TracingOps extends Base {
    private readonly threadBackfillTasks = new Map<string, Promise<void>>();

    /** Sessions, events and threads are created by their first write; the manifest owns their indexes. */
    private async ensureTracingIndexes(): Promise<void> {
      await ensureTenantCollectionsIndexes(this.getTenantDb(), [
        COLLECTIONS.agentTracingSessions,
        COLLECTIONS.agentTracingEvents,
        COLLECTIONS.agentTracingThreads,
        COLLECTIONS.agentTracingDaily,
      ]);
    }

    private buildAgentTracingDashboardMatch(
      filters?: { from?: string; to?: string; createdFrom?: string },
      projectId?: string,
    ): Record<string, unknown> {
      const match: Record<string, unknown> = {};
      if (projectId) {
        match.projectId = projectId;
      }
      if (filters?.from || filters?.to) {
        const startedAt: { $gte?: Date; $lte?: Date } = {};
        if (filters.from) startedAt.$gte = new Date(filters.from);
        if (filters.to) startedAt.$lte = new Date(filters.to);
        match.startedAt = startedAt;
      }
      // Sessions created from this instant on (the days before it are read from the daily rollup).
      if (filters?.createdFrom) {
        match.createdAt = { $gte: new Date(filters.createdFrom) };
      }
      return match;
    }

    private toAggregateNumber(value: unknown): number {
      const numberValue = Number(value ?? 0);
      return Number.isFinite(numberValue) ? numberValue : 0;
    }

    private toAggregateDate(value: unknown): Date | undefined {
      if (!value) return undefined;
      const date = value instanceof Date ? value : new Date(String(value));
      return Number.isNaN(date.getTime()) ? undefined : date;
    }

    private buildEmptyAgentTracingDashboardAggregate(): IAgentTracingDashboardAggregate {
      return {
        recentSessions: [],
        recentAgents: [],
        recentAgentsTotal: 0,
        analytics: {
          totals: {
            sessionsCount: 0,
            totalEvents: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            totalCachedInputTokens: 0,
            totalTokens: 0,
            totalDurationMs: 0,
            averageInputTokensPerSession: 0,
            averageOutputTokensPerSession: 0,
            averageCachedInputTokensPerSession: 0,
            averageTokensPerSession: 0,
            averageDurationMs: 0,
          },
          tools: {
            totals: {
              totalCalls: 0,
              errorCalls: 0,
              successCalls: 0,
              errorRate: 0,
            },
            items: [],
          },
          statuses: [],
          models: [],
          agents: [],
          daily: [],
        },
      };
    }

    private triggerAgentTracingThreadBackfill(projectId?: string): void {
      const dbName = this.getTenantDb().databaseName;
      const normalizedProjectId =
        typeof projectId === 'string' && projectId.trim().length > 0
          ? projectId.trim()
          : undefined;
      const taskKey = `${dbName}:${normalizedProjectId || '__legacy__'}`;

      if (this.threadBackfillTasks.has(taskKey)) {
        return;
      }

      const task = this.backfillAgentTracingThreads(normalizedProjectId)
        .catch((error) => {
          logger.warn('Agent tracing thread backfill failed', {
            dbName,
            error,
            projectId: normalizedProjectId,
          });
        })
        .finally(() => {
          this.threadBackfillTasks.delete(taskKey);
        });

      this.threadBackfillTasks.set(taskKey, task);
    }

    private async aggregateAgentTracingThreadsFromSessions(
      filters?: Record<string, unknown>,
      projectId?: string,
    ): Promise<{ threads: Array<Record<string, unknown>>; total: number }> {
      const db = this.getTenantDb();
      const sessionMatch: Record<string, unknown> = {
        threadId: { $type: 'string', $ne: '' },
        ...this.buildProjectScopeFilter(projectId),
      };

      const postGroupMatch: Record<string, unknown> = {};
      const normalizedAgentName =
        typeof filters?.agentName === 'string' ? filters.agentName.trim() : '';
      const normalizedThreadId =
        typeof filters?.threadId === 'string' ? filters.threadId.trim() : '';

      if (normalizedThreadId) {
        postGroupMatch.threadId = {
          $regex: this.escapeRegex(normalizedThreadId),
          $options: 'i',
        };
      }

      if (normalizedAgentName) {
        postGroupMatch.agents = {
          $elemMatch: {
            $regex: this.escapeRegex(normalizedAgentName),
            $options: 'i',
          },
        };
      }

      if (typeof filters?.status === 'string' && filters.status.trim()) {
        postGroupMatch.latestStatus = filters.status;
      }

      if (filters?.from || filters?.to) {
        const startedAt: { $gte?: Date; $lte?: Date } = {};
        if (typeof filters?.from === 'string') startedAt.$gte = new Date(filters.from);
        if (typeof filters?.to === 'string') startedAt.$lte = new Date(filters.to);
        postGroupMatch.startedAt = startedAt;
      }

      const limit = Math.max(0, parseInt(String(filters?.limit ?? '50'), 10) || 0);
      const skip = Math.max(0, parseInt(String(filters?.skip ?? '0'), 10) || 0);

      const [result] = await db
        .collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions)
        .aggregate([
          { $match: sessionMatch },
          { $sort: { startedAt: 1, createdAt: 1 } },
          {
            $group: {
              _id: '$threadId',
              threadId: { $first: '$threadId' },
              sessionsCount: { $sum: 1 },
              agents: { $addToSet: '$agentName' },
              statuses: { $addToSet: '$status' },
              startedAt: { $min: '$startedAt' },
              endedAt: { $max: '$endedAt' },
              totalEvents: { $sum: { $ifNull: ['$totalEvents', 0] } },
              totalInputTokens: { $sum: { $ifNull: ['$totalInputTokens', 0] } },
              totalOutputTokens: { $sum: { $ifNull: ['$totalOutputTokens', 0] } },
              totalDurationMs: { $sum: { $ifNull: ['$durationMs', 0] } },
              latestStatus: { $last: '$status' },
              modelsUsed: { $addToSet: '$modelsUsed' },
            },
          },
          ...(Object.keys(postGroupMatch).length > 0 ? [{ $match: postGroupMatch }] : []),
          { $sort: { startedAt: -1 } },
          {
            $facet: {
              items: [{ $skip: skip }, { $limit: limit }],
              total: [{ $count: 'count' }],
            },
          },
        ])
        .toArray() as Array<{
        items: Array<Record<string, unknown>>;
        total: Array<{ count?: number }>;
      }>;

      const items = result?.items ?? [];
      const total = Number(result?.total?.[0]?.count || 0);

      return {
        threads: items.map((thread) => {
          const statuses = this.normalizeStringArray(thread.statuses);
          return {
            threadId: thread.threadId as string,
            sessionsCount: Number(thread.sessionsCount || 0),
            agents: this.normalizeStringArray(thread.agents),
            statuses,
            latestStatus:
              (typeof thread.latestStatus === 'string' && thread.latestStatus) ||
              statuses[statuses.length - 1] ||
              'unknown',
            startedAt: thread.startedAt as Date,
            endedAt: thread.endedAt as Date,
            totalEvents: Number(thread.totalEvents || 0),
            totalInputTokens: Number(thread.totalInputTokens || 0),
            totalOutputTokens: Number(thread.totalOutputTokens || 0),
            totalDurationMs: Number(thread.totalDurationMs || 0),
            modelsUsed: this.normalizeStringArray(thread.modelsUsed),
          };
        }),
        total,
      };
    }

    // ── Private thread helpers ───────────────────────────────────────

    private async syncAgentTracingThread(threadId: string, projectId?: string): Promise<void> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const normalizedThreadId = this.normalizeThreadId(threadId);
      if (!normalizedThreadId) {
        return;
      }

      const sessionMatch: Record<string, unknown> = {
        threadId: normalizedThreadId,
        ...this.buildProjectScopeFilter(projectId),
      };

      const threadFilter: Record<string, unknown> = {
        threadId: normalizedThreadId,
        ...this.buildProjectScopeFilter(projectId),
      };

      const [summary] = await db
        .collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions)
        .aggregate([
          { $match: sessionMatch },
          { $sort: { startedAt: 1, createdAt: 1 } },
          {
            $group: {
              _id: '$threadId',
              tenantId: { $first: '$tenantId' },
              projectId: { $first: '$projectId' },
              sessionsCount: { $sum: 1 },
              agents: { $addToSet: '$agentName' },
              statuses: { $addToSet: '$status' },
              startedAt: { $min: '$startedAt' },
              endedAt: { $max: '$endedAt' },
              totalEvents: { $sum: { $ifNull: ['$totalEvents', 0] } },
              totalInputTokens: { $sum: { $ifNull: ['$totalInputTokens', 0] } },
              totalOutputTokens: { $sum: { $ifNull: ['$totalOutputTokens', 0] } },
              totalDurationMs: { $sum: { $ifNull: ['$durationMs', 0] } },
              latestStatus: { $last: '$status' },
              modelsUsed: { $addToSet: '$modelsUsed' },
              toolsUsed: { $addToSet: '$toolsUsed' },
            },
          },
        ])
        .toArray();

      if (!summary) {
        await db
          .collection(COLLECTIONS.agentTracingThreads)
          .deleteOne(threadFilter);
        return;
      }

      const statuses = this.normalizeStringArray(summary.statuses);
      const latestStatus =
        (typeof summary.latestStatus === 'string' && summary.latestStatus.trim()) ||
        statuses[statuses.length - 1] ||
        'unknown';
      const now = new Date();

      await db
        .collection(COLLECTIONS.agentTracingThreads)
        .updateOne(
          threadFilter,
          {
            $set: {
              threadId: normalizedThreadId,
              tenantId: summary.tenantId,
              projectId:
                typeof summary.projectId === 'string' && summary.projectId.trim()
                  ? summary.projectId
                  : undefined,
              sessionsCount: Number(summary.sessionsCount || 0),
              agents: this.normalizeStringArray(summary.agents),
              statuses,
              latestStatus,
              startedAt: summary.startedAt,
              endedAt: summary.endedAt,
              totalEvents: Number(summary.totalEvents || 0),
              totalInputTokens: Number(summary.totalInputTokens || 0),
              totalOutputTokens: Number(summary.totalOutputTokens || 0),
              totalDurationMs: Number(summary.totalDurationMs || 0),
              modelsUsed: this.normalizeStringArray(summary.modelsUsed),
              toolsUsed: this.normalizeStringArray(summary.toolsUsed),
              updatedAt: now,
            },
            $setOnInsert: {
              createdAt: now,
            },
          },
          { upsert: true },
        );
    }

    private async backfillAgentTracingThreads(projectId?: string): Promise<void> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();

      const match: Record<string, unknown> = {
        threadId: { $type: 'string', $ne: '' },
        ...this.buildProjectScopeFilter(projectId),
      };

      const threadIds = await db
        .collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions)
        .aggregate([
          { $match: match },
          { $group: { _id: '$threadId' } },
          { $project: { _id: 0, threadId: '$_id' } },
        ])
        .toArray();

      for (const item of threadIds) {
        if (typeof item.threadId === 'string' && item.threadId.trim()) {
          await this.syncAgentTracingThread(item.threadId, projectId);
        }
      }
    }

    private async listAgentTracingThreadsFromCollection(
      filters?: Record<string, unknown>,
      projectId?: string,
    ): Promise<{ threads: Array<Record<string, unknown>>; total: number }> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const match: Record<string, unknown> = {
        ...this.buildProjectScopeFilter(projectId),
      };

      const normalizedAgentName =
        typeof filters?.agentName === 'string' ? filters.agentName.trim() : '';
      const normalizedThreadId =
        typeof filters?.threadId === 'string' ? filters.threadId.trim() : '';

      if (normalizedThreadId) {
        match.threadId = {
          $regex: this.escapeRegex(normalizedThreadId),
          $options: 'i',
        };
      }

      if (normalizedAgentName) {
        match.agents = {
          $elemMatch: {
            $regex: this.escapeRegex(normalizedAgentName),
            $options: 'i',
          },
        };
      }

      if (typeof filters?.status === 'string' && filters.status.trim()) {
        match.latestStatus = filters.status;
      }

      if (filters?.from || filters?.to) {
        const startedAt: { $gte?: Date; $lte?: Date } = {};
        if (typeof filters?.from === 'string') startedAt.$gte = new Date(filters.from);
        if (typeof filters?.to === 'string') startedAt.$lte = new Date(filters.to);
        match.startedAt = startedAt;
      }

      // The materialized thread rollup has no metadata of its own (a thread
      // spans several sessions, each with its own bag) — resolve to the
      // threadIds of matching sessions first, same key charset the ingest
      // sanitizer enforces.
      const metadataKey =
        typeof filters?.metadataKey === 'string' ? filters.metadataKey.trim() : '';
      const metadataValue =
        typeof filters?.metadataValue === 'string' ? filters.metadataValue : undefined;
      if (metadataKey && /^[a-zA-Z0-9_]{1,40}$/.test(metadataKey) && metadataValue !== undefined) {
        const matchingThreadIds = await db
          .collection(COLLECTIONS.agentTracingSessions)
          .distinct('threadId', {
            ...this.buildProjectScopeFilter(projectId),
            [`metadata.${metadataKey}`]: metadataValue,
            threadId: { $exists: true, $ne: null },
          });
        match.threadId = { $in: matchingThreadIds };
      }

      const limit = parseInt(String(filters?.limit ?? '50'));
      const skip = parseInt(String(filters?.skip ?? '0'));

      const [threads, total] = await Promise.all([
        db
          .collection(COLLECTIONS.agentTracingThreads)
          .find(match)
          .sort({ startedAt: -1 })
          .skip(skip)
          .limit(limit)
          .toArray(),
        db
          .collection(COLLECTIONS.agentTracingThreads)
          .countDocuments(match),
      ]);

      return {
        threads: threads.map((thread) => ({
          threadId: thread.threadId as string,
          sessionsCount: Number(thread.sessionsCount || 0),
          agents: this.normalizeStringArray(thread.agents),
          statuses: this.normalizeStringArray(thread.statuses),
          latestStatus:
            (typeof thread.latestStatus === 'string' && thread.latestStatus) ||
            'unknown',
          startedAt: thread.startedAt as Date,
          endedAt: thread.endedAt as Date,
          totalEvents: Number(thread.totalEvents || 0),
          totalInputTokens: Number(thread.totalInputTokens || 0),
          totalOutputTokens: Number(thread.totalOutputTokens || 0),
          totalDurationMs: Number(thread.totalDurationMs || 0),
          modelsUsed: this.normalizeStringArray(thread.modelsUsed),
        })),
        total,
      };
    }

    // ── Session operations ───────────────────────────────────────────

    async createAgentTracingSession(
      session: Omit<IAgentTracingSession, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IAgentTracingSession> {
      const db = this.getTenantDb();
      const now = new Date();
      const normalizedThreadId = this.normalizeThreadId(session.threadId);
      const sessionData = {
        ...session,
        threadId: normalizedThreadId,
        createdAt: now,
        updatedAt: now,
      };

      // Callers decide create-vs-update from a read taken earlier in the request,
      // and the write itself runs in the background. Two starts for one sessionId
      // arriving within that window both saw "no session" and would each insert,
      // leaving duplicate documents that every aggregation counts twice. Upserting
      // on the identity keys collapses that to one document.
      //
      // `_id` is stripped because `$setOnInsert: {_id: undefined}` stores a literal
      // null — after which the next distinct session fails on the `_id_` index.
      // `insertOne` generated an id instead, so the old code was immune.
      const { _id: _ignoredId, ...insertData } = sessionData as typeof sessionData & { _id?: unknown };
      const identity = { sessionId: sessionData.sessionId, projectId: sessionData.projectId };
      const result = await db
        .collection(COLLECTIONS.agentTracingSessions)
        .findOneAndUpdate(identity, { $setOnInsert: insertData }, { upsert: true, returnDocument: 'after' });

      // `$setOnInsert` is a no-op when the document already exists, which would
      // silently discard the caller's payload — the OTLP path in particular
      // arrives with fully merged totals. Apply them explicitly in that case.
      const created = result?.createdAt instanceof Date
        && result.createdAt.getTime() === sessionData.createdAt.getTime();
      if (result && !created) {
        await this.updateAgentTracingSession(sessionData.sessionId, insertData, sessionData.projectId);
      }

      if (normalizedThreadId) {
        await this.syncAgentTracingThread(normalizedThreadId, sessionData.projectId);
      }

      return {
        ...sessionData,
        _id: result?._id?.toString() ?? '',
      };
    }

    async countAgentTracingDistinctAgents(projectId?: string): Promise<number> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const match: Record<string, unknown> = {
        agentName: { $type: 'string', $ne: '' },
      };

      if (projectId) {
        match.projectId = projectId;
      }

      const result = await db
        .collection(COLLECTIONS.agentTracingSessions)
        .aggregate([{ $match: match }, { $group: { _id: '$agentName' } }, { $count: 'count' }])
        .toArray();

      const count = (result[0] as { count?: number } | undefined)?.count;
      return typeof count === 'number' ? count : 0;
    }

    async agentTracingAgentExists(agentName: string, projectId?: string): Promise<boolean> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const trimmed = agentName.trim();
      if (!trimmed) {
        return false;
      }

      const existing = await db
        .collection(COLLECTIONS.agentTracingSessions)
        .findOne(projectId ? { projectId, agentName: trimmed } : { agentName: trimmed }, {
          projection: { _id: 1 },
        });

      return Boolean(existing);
    }

    async cleanupAgentTracingRetention(options: {
      projectId?: string;
      olderThan: Date;
      batchSize?: number;
    }): Promise<{ sessionsDeleted: number; eventsDeleted: number }> {
      const db = this.getTenantDb();

      const batchSize = Math.max(1, Math.min(options.batchSize ?? 500, 2000));
      const cutoff = options.olderThan;

      const sessionQuery: Record<string, unknown> = {
        $or: [
          { startedAt: { $lt: cutoff } },
          { startedAt: { $exists: false }, createdAt: { $lt: cutoff } },
        ],
      };
      if (options.projectId) {
        sessionQuery.projectId = options.projectId;
      }

      let sessionsDeleted = 0;
      let eventsDeleted = 0;

      while (true) {
        const sessions = await db
          .collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions)
          .find(sessionQuery, { projection: { sessionId: 1, threadId: 1, projectId: 1 } })
          .limit(batchSize)
          .toArray();

        const affectedThreads = new Map<string, { threadId: string; projectId?: string }>();
        sessions.forEach((session) => {
          const normalizedThreadId = this.normalizeThreadId(session.threadId);
          if (!normalizedThreadId) {
            return;
          }

          const normalizedProjectId =
            typeof session.projectId === 'string' && session.projectId.trim().length > 0
              ? session.projectId.trim()
              : undefined;
          const key = `${normalizedThreadId}::${normalizedProjectId || '__legacy__'}`;

          affectedThreads.set(key, {
            threadId: normalizedThreadId,
            projectId: normalizedProjectId,
          });
        });

        const sessionIds = sessions
          .map((s) => s.sessionId)
          .filter((value): value is string => typeof value === 'string' && value.length > 0);

        if (sessionIds.length === 0) {
          break;
        }

        const eventQuery: Record<string, unknown> = { sessionId: { $in: sessionIds } };
        if (options.projectId) {
          eventQuery.projectId = options.projectId;
        }

        const eventResult = await db
          .collection(COLLECTIONS.agentTracingEvents)
          .deleteMany(eventQuery);
        eventsDeleted += eventResult.deletedCount ?? 0;

        const sessionDeleteQuery: Record<string, unknown> = { sessionId: { $in: sessionIds } };
        if (options.projectId) {
          sessionDeleteQuery.projectId = options.projectId;
        }

        const sessionResult = await db
          .collection(COLLECTIONS.agentTracingSessions)
          .deleteMany(sessionDeleteQuery);
        sessionsDeleted += sessionResult.deletedCount ?? 0;

        for (const affectedThread of affectedThreads.values()) {
          await this.syncAgentTracingThread(
            affectedThread.threadId,
            affectedThread.projectId,
          );
        }
      }

      return { sessionsDeleted, eventsDeleted };
    }

    /**
     * Fold one event into a session's running totals atomically.
     *
     * The alternative — read the session, add, write the sum back — loses events:
     * a session's events are posted concurrently, so several of them read the
     * same baseline and the last write discards the rest. Letting the server do
     * the addition means every event lands exactly once.
     *
     * This is an aggregation-pipeline update rather than plain `$inc` for two
     * reasons. `$inc` rejects the WHOLE update if any incremented path currently
     * holds a non-number — and session fields come from unvalidated client JSON,
     * so one `"500"` in a batch-ingested summary would silently swallow every
     * subsequent event. And the pipeline can read the column it just computed,
     * which keeps `summary.*` equal to the denormalized column instead of letting
     * the two drift apart when they did not start out equal.
     */
    async applyAgentTracingSessionEvent(
      sessionId: string,
      delta: AgentTracingSessionEventDelta,
      projectId?: string,
    ): Promise<void> {
      const db = this.getTenantDb();
      const collection = db.collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions);
      const filter = projectId ? { sessionId, projectId } : { sessionId };

      /** Current value of a field as a number, treating anything unusable as 0. */
      const asNumber = (path: string) => ({
        $convert: { input: `$${path}`, to: 'double', onError: 0, onNull: 0 },
      });
      const plus = (path: string, amount: number | undefined) => ({
        $add: [asNumber(path), typeof amount === 'number' && Number.isFinite(amount) ? amount : 0],
      });
      const asObject = (path: string) => ({
        $cond: [{ $eq: [{ $type: `$${path}` }, 'object'] }, `$${path}`, {}],
      });
      const asArray = (path: string) => ({
        $cond: [{ $isArray: `$${path}` }, `$${path}`, []],
      });

      // Mongo reads `.` and `$` in a field path as structure, so an event type
      // carrying either would land in the wrong place (or be rejected outright).
      const eventType = delta.eventType?.replace(/[.$]/g, '_');
      const eventCounts = eventType
        ? {
            $mergeObjects: [
              asObject('eventCounts'),
              { [eventType]: { $add: [asNumber(`eventCounts.${eventType}`), 1] } },
            ],
          }
        : asObject('eventCounts');

      // An abnormal-but-not-truncated finishReason (e.g. a content filter) isn't
      // counted here — truncatedEvents specifically tracks token/length cutoffs,
      // the usual explanation for a truncated or unparseable answer.
      const isTruncated = isTruncatedFinishReason(normalizeFinishReason(delta.finishReason));

      const totals = {
        totalEvents: plus('totalEvents', 1),
        totalInputTokens: plus('totalInputTokens', delta.inputTokens),
        totalOutputTokens: plus('totalOutputTokens', delta.outputTokens),
        totalCachedInputTokens: plus('totalCachedInputTokens', delta.cachedInputTokens),
        totalReasoningTokens: plus('totalReasoningTokens', delta.reasoningTokens),
        truncatedEvents: plus('truncatedEvents', isTruncated ? 1 : 0),
        errorEvents: plus('errorEvents', delta.errorEvents),
        toolErrors: plus('toolErrors', delta.toolErrors),
        aiErrors: plus('aiErrors', delta.aiErrors),
      };

      // A late error event flips a session that already finished as healthy with a
      // DERIVED status: events are posted fire-and-forget and can land after `/end`.
      const flipToError = typeof delta.errorEvents === 'number' && delta.errorEvents > 0;
      const statusStage = flipToError
        ? {
            status: {
              $cond: [
                {
                  $and: [
                    { $in: [{ $ifNull: ['$status', 'unknown'] }, ['success', 'partial', 'unknown', 'completed']] },
                    // An explicit client status (a recovered run reported as 'success') is never overridden.
                    { $ne: ['$statusExplicit', true] },
                  ],
                },
                'error',
                '$status',
              ],
            },
          }
        : {};

      await collection.updateOne(filter, [
        { $set: { ...totals, eventCounts } },
        {
          $set: {
            ...statusStage,
            updatedAt: new Date(),
            modelsUsed: { $setUnion: [asArray('modelsUsed'), delta.modelsUsed ?? []] },
            toolsUsed: { $setUnion: [asArray('toolsUsed'), delta.toolsUsed ?? []] },
            // Second stage so these read the totals the first stage just wrote,
            // keeping the summary and the columns from diverging.
            summary: {
              $mergeObjects: [
                asObject('summary'),
                {
                  totalInputTokens: '$totalInputTokens',
                  totalOutputTokens: '$totalOutputTokens',
                  totalCachedInputTokens: '$totalCachedInputTokens',
                  totalDurationMs: plus('summary.totalDurationMs', delta.durationMs),
                  eventCounts: '$eventCounts',
                },
              ],
            },
          },
        },
      ]);

      // The read-modify-write path this replaced went through
      // `updateAgentTracingSession`, which refreshed the materialized thread
      // rollup on every event. Without this the Threads screen reports zeros for
      // the whole life of a running session.
      const session = await collection.findOne(filter, { projection: { threadId: 1, projectId: 1 } });
      const threadId = this.normalizeThreadId(session?.threadId);
      if (threadId) {
        await this.syncAgentTracingThread(threadId, session?.projectId ?? projectId);
      }
    }

    async listStaleAgentTracingSessions(input: {
      updatedBefore: Date;
      limit: number;
      source?: string;
    }): Promise<IAgentTracingSession[]> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const n = Number(input.limit);
      const limit = Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), 1), 5000) : 500;
      // `source` is an equality filter on top of the (status, updatedAt) index range; no extra index (hot write path).
      const filter: Record<string, unknown> = { status: 'in_progress', updatedAt: { $lt: input.updatedBefore } };
      if (typeof input.source === 'string') filter.source = input.source;
      const docs = await db
        .collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions)
        .find(
          filter,
          { projection: { config: 0, agent: 0, summary: 0, errors: 0, eventCounts: 0 } },
        )
        .sort({ updatedAt: 1 })
        .limit(limit)
        .toArray();
      return docs.map((doc) => ({ ...doc, _id: doc._id?.toString() }) as IAgentTracingSession);
    }

    async abandonAgentTracingSession(input: {
      projectId: string;
      sessionId: string;
      updatedBefore: Date;
    }): Promise<IAgentTracingSession | null> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const collection = db.collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions);
      // A literal date, not $$NOW: $$NOW is not confirmed on Cosmos (Mongo vCore).
      const abandonedAt = new Date();
      // Compare-and-set: only a session that is STILL in progress and idle past
      // the cutoff is abandoned, so a concurrent late event or /end wins.
      const filter: Record<string, unknown> = {
        sessionId: input.sessionId,
        status: 'in_progress',
        updatedAt: { $lt: input.updatedBefore },
      };
      if (input.projectId) filter.projectId = input.projectId;

      const result = await collection.findOneAndUpdate(
        filter,
        [
          {
            $set: {
              status: 'abandoned',
              endedAt: '$updatedAt',
              durationMs: {
                $cond: [
                  { $eq: [{ $type: '$startedAt' }, 'date'] },
                  { $max: [0, { $subtract: ['$updatedAt', '$startedAt'] }] },
                  { $ifNull: ['$durationMs', 0] },
                ],
              },
              updatedAt: abandonedAt,
            },
          },
        ],
        { returnDocument: 'after' },
      );
      if (!result) return null;

      const abandoned = { ...result, _id: result._id?.toString() } as IAgentTracingSession;
      const threadId = this.normalizeThreadId(abandoned.threadId);
      if (threadId) {
        await this.syncAgentTracingThread(threadId, abandoned.projectId ?? (input.projectId || undefined));
      }
      return abandoned;
    }

    async updateAgentTracingSession(
      sessionId: string,
      data: Partial<IAgentTracingSession>,
      projectId?: string,
    ): Promise<IAgentTracingSession | null> {
      const db = this.getTenantDb();
      const collection = db.collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions);
      const filter = projectId ? { sessionId, projectId } : { sessionId };

      const previousSession = await collection.findOne(filter, {
        projection: { threadId: 1, projectId: 1 },
      });

      const updateData = {
        ...data,
        updatedAt: new Date(),
      };

      if ('threadId' in updateData) {
        updateData.threadId = this.normalizeThreadId(updateData.threadId);
      }

      const result = await collection
        .findOneAndUpdate(
          filter,
          { $set: updateData },
          { returnDocument: 'after' },
        );

      if (!result) return null;

      const updatedSession = {
        ...result,
        _id: result._id.toString(),
      } as IAgentTracingSession;

      const previousThreadId = this.normalizeThreadId(previousSession?.threadId);
      const previousProjectId =
        typeof previousSession?.projectId === 'string' && previousSession.projectId.trim().length > 0
          ? previousSession.projectId.trim()
          : undefined;
      const updatedThreadId = this.normalizeThreadId(updatedSession.threadId);
      const updatedProjectId =
        typeof updatedSession.projectId === 'string' && updatedSession.projectId.trim().length > 0
          ? updatedSession.projectId.trim()
          : projectId;

      if (updatedThreadId) {
        await this.syncAgentTracingThread(updatedThreadId, updatedProjectId);
      }

      if (
        previousThreadId &&
        (previousThreadId !== updatedThreadId || previousProjectId !== updatedProjectId)
      ) {
        await this.syncAgentTracingThread(previousThreadId, previousProjectId);
      }

      return updatedSession;
    }

    async findAgentTracingSessionById(
      sessionId: string,
      projectId?: string,
    ): Promise<IAgentTracingSession | null> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const session = await db
        .collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions)
        .findOne(projectId ? { sessionId, projectId } : { sessionId });

      if (!session) return null;

      return {
        ...session,
        _id: session._id?.toString(),
      };
    }

    async listAgentTracingSessions(
      filters?: Record<string, unknown>,
      projectId?: string,
    ): Promise<{ sessions: IAgentTracingSession[]; total: number }> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const query: Record<string, unknown> = {};

      if (projectId) {
        query.projectId = projectId;
      }

      const exactAgentName =
        typeof filters?.agentNameExact === 'string' ? filters.agentNameExact.trim() : '';
      const partialAgentName =
        typeof filters?.agentName === 'string' ? filters.agentName.trim() : '';

      if (exactAgentName) {
        query.agentName = exactAgentName;
      } else if (partialAgentName) {
        query.agentName = {
          $regex: this.escapeRegex(partialAgentName),
          $options: 'i',
        };
      }

      if (filters?.status) {
        query.status = filters.status;
      }

      if (filters?.threadId) {
        query.threadId = this.normalizeThreadId(filters.threadId) ?? filters.threadId;
      }

      if (filters?.from || filters?.to) {
        const startedAt: { $gte?: Date; $lte?: Date } = {};
        if (typeof filters.from === 'string') startedAt.$gte = new Date(filters.from);
        if (typeof filters.to === 'string') startedAt.$lte = new Date(filters.to);
        query.startedAt = startedAt;
      }
      // Sessions created from this instant on (the days before it are read from the daily rollup).
      if (typeof filters?.createdFrom === 'string') {
        query.createdAt = { $gte: new Date(filters.createdFrom) };
      }

      const freeText =
        typeof filters?.query === 'string' ? filters.query.trim() : '';
      if (freeText) {
        const escaped = this.escapeRegex(freeText);
        query.$or = [
          { sessionId: { $regex: escaped, $options: 'i' } },
          { threadId: { $regex: escaped, $options: 'i' } },
          { agentName: { $regex: escaped, $options: 'i' } },
        ];
      }

      // Same key charset the ingest sanitizer enforces (client-tracing.ts) —
      // this becomes a literal Mongo field path (`metadata.<key>`), so an
      // unvalidated key would be a query-shape injection surface.
      const metadataKey =
        typeof filters?.metadataKey === 'string' ? filters.metadataKey.trim() : '';
      const metadataValue =
        typeof filters?.metadataValue === 'string' ? filters.metadataValue : undefined;
      if (metadataKey && /^[a-zA-Z0-9_]{1,40}$/.test(metadataKey) && metadataValue !== undefined) {
        query[`metadata.${metadataKey}`] = metadataValue;
      }

      // "Only sessions with truncatedEvents > 0" filter.
      if (filters?.truncated === true) {
        query.truncatedEvents = { $gt: 0 };
      }

      const limit = Math.max(0, parseInt(String(filters?.limit ?? '50'), 10) || 0);
      const skip = Math.max(0, parseInt(String(filters?.skip ?? '0'), 10) || 0);
      const includeTotal = filters?.includeTotal !== false;
      const projection =
        filters?.projection && typeof filters.projection === 'object'
          ? (filters.projection as Record<string, 0 | 1>)
          : undefined;

      const collection = db.collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions);

      const sessionsPromise =
        limit > 0
          ? collection
            .find(query, projection ? { projection } : undefined)
            .sort({ startedAt: -1 })
            .limit(limit)
            .skip(skip)
            .toArray()
          : Promise.resolve([] as IAgentTracingSession[]);

      const totalPromise = includeTotal
        ? collection.countDocuments(query)
        : Promise.resolve<number | null>(null);

      const [sessions, total] = await Promise.all([sessionsPromise, totalPromise]);

      return {
        sessions: sessions.map((session: IAgentTracingSession) => ({
          ...session,
          _id: session._id?.toString(),
        })),
        total: total ?? sessions.length,
      };
    }

    async aggregateAgentTracingDashboard(
      filters?: { from?: string; to?: string; timezone?: string; createdFrom?: string },
      projectId?: string,
    ): Promise<IAgentTracingDashboardAggregate> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const collection = db.collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions);
      const match = this.buildAgentTracingDashboardMatch(filters, projectId);
      const activityDate = { $ifNull: ['$startedAt', '$createdAt'] };

      const [
        recentSessions,
        totalsRows,
        statusRows,
        modelRows,
        toolRows,
        agentRows,
        dailyRows,
      ] = await Promise.all([
        collection
          .find(match, {
            projection: {
              sessionId: 1,
              agentName: 1,
              status: 1,
              startedAt: 1,
              durationMs: 1,
              totalEvents: 1,
              totalInputTokens: 1,
              totalOutputTokens: 1,
            },
          })
          .sort({ startedAt: -1, createdAt: -1 })
          .limit(10)
          .toArray(),
        collection.aggregate([
          { $match: match },
          {
            $group: {
              _id: null,
              sessionsCount: { $sum: 1 },
              totalEvents: { $sum: { $ifNull: ['$totalEvents', 0] } },
              totalInputTokens: { $sum: { $ifNull: ['$totalInputTokens', 0] } },
              totalOutputTokens: { $sum: { $ifNull: ['$totalOutputTokens', 0] } },
              totalCachedInputTokens: { $sum: { $ifNull: ['$totalCachedInputTokens', 0] } },
              totalTokens: {
                $sum: {
                  $add: [
                    { $ifNull: ['$totalInputTokens', 0] },
                    { $ifNull: ['$totalOutputTokens', 0] },
                  ],
                },
              },
              totalDurationMs: { $sum: { $ifNull: ['$durationMs', 0] } },
            },
          },
        ]).toArray(),
        collection.aggregate([
          { $match: match },
          { $group: { _id: { $ifNull: ['$status', 'unknown'] }, count: { $sum: 1 } } },
          { $sort: { count: -1 } },
        ]).toArray(),
        collection.aggregate([
          { $match: match },
          { $unwind: '$modelsUsed' },
          { $match: { modelsUsed: { $type: 'string', $ne: '' } } },
          { $group: { _id: '$modelsUsed', sessionsCount: { $sum: 1 } } },
          { $sort: { sessionsCount: -1 } },
        ]).toArray(),
        collection.aggregate([
          { $match: match },
          { $unwind: '$toolsUsed' },
          { $match: { toolsUsed: { $type: 'string', $ne: '' } } },
          {
            $group: {
              _id: '$toolsUsed',
              totalCalls: { $sum: 1 },
              errorCalls: {
                $sum: {
                  $cond: [{ $eq: ['$status', 'error'] }, 1, 0],
                },
              },
            },
          },
          { $sort: { totalCalls: -1 } },
        ]).toArray(),
        collection.aggregate([
          { $match: match },
          { $sort: { startedAt: -1, createdAt: -1 } },
          {
            $group: {
              _id: { $ifNull: ['$agentName', 'unknown'] },
              latestSessionAt: { $first: activityDate },
              latestStatus: { $first: '$status' },
              sessionsCount: { $sum: 1 },
              totalEvents: { $sum: { $ifNull: ['$totalEvents', 0] } },
              totalInputTokens: { $sum: { $ifNull: ['$totalInputTokens', 0] } },
              totalOutputTokens: { $sum: { $ifNull: ['$totalOutputTokens', 0] } },
              totalCachedInputTokens: { $sum: { $ifNull: ['$totalCachedInputTokens', 0] } },
              totalTokens: {
                $sum: {
                  $add: [
                    { $ifNull: ['$totalInputTokens', 0] },
                    { $ifNull: ['$totalOutputTokens', 0] },
                  ],
                },
              },
              totalDurationMs: { $sum: { $ifNull: ['$durationMs', 0] } },
            },
          },
        ]).toArray(),
        collection.aggregate([
          { $match: match },
          {
            $group: {
              _id: {
                $dateToString: {
                  date: activityDate,
                  format: '%Y-%m-%d',
                  timezone: 'UTC',
                },
              },
              sessionsCount: { $sum: 1 },
              totalEvents: { $sum: { $ifNull: ['$totalEvents', 0] } },
              totalTokens: {
                $sum: {
                  $add: [
                    { $ifNull: ['$totalInputTokens', 0] },
                    { $ifNull: ['$totalOutputTokens', 0] },
                  ],
                },
              },
              totalDurationMs: { $sum: { $ifNull: ['$durationMs', 0] } },
            },
          },
          { $sort: { _id: 1 } },
        ]).toArray(),
      ]);

      const totalsRow = totalsRows[0];
      const sessionsCount = this.toAggregateNumber(totalsRow?.sessionsCount);
      if (sessionsCount === 0) {
        return this.buildEmptyAgentTracingDashboardAggregate();
      }

      const totalInputTokens = this.toAggregateNumber(totalsRow?.totalInputTokens);
      const totalOutputTokens = this.toAggregateNumber(totalsRow?.totalOutputTokens);
      const totalCachedInputTokens = this.toAggregateNumber(totalsRow?.totalCachedInputTokens);
      const totalTokens = this.toAggregateNumber(totalsRow?.totalTokens);
      const totalDurationMs = this.toAggregateNumber(totalsRow?.totalDurationMs);
      const totals = {
        sessionsCount,
        totalEvents: this.toAggregateNumber(totalsRow?.totalEvents),
        totalInputTokens,
        totalOutputTokens,
        totalCachedInputTokens,
        totalTokens,
        totalDurationMs,
        averageInputTokensPerSession: Math.round(totalInputTokens / sessionsCount),
        averageOutputTokensPerSession: Math.round(totalOutputTokens / sessionsCount),
        averageCachedInputTokensPerSession: Math.round(totalCachedInputTokens / sessionsCount),
        averageTokensPerSession: Math.round(totalTokens / sessionsCount),
        averageDurationMs: Math.round(totalDurationMs / sessionsCount),
      };

      const agents = agentRows.map((row) => {
        const agentSessionsCount = this.toAggregateNumber(row.sessionsCount);
        const agentInputTokens = this.toAggregateNumber(row.totalInputTokens);
        const agentOutputTokens = this.toAggregateNumber(row.totalOutputTokens);
        const agentCachedInputTokens = this.toAggregateNumber(row.totalCachedInputTokens);
        const agentTokens = this.toAggregateNumber(row.totalTokens);
        const agentDurationMs = this.toAggregateNumber(row.totalDurationMs);
        const name = String(row._id ?? 'unknown');

        return {
          name,
          label: name,
          latestSessionAt: this.toAggregateDate(row.latestSessionAt),
          latestStatus: row.latestStatus ? String(row.latestStatus) : undefined,
          sessionsCount: agentSessionsCount,
          totalEvents: this.toAggregateNumber(row.totalEvents),
          totalInputTokens: agentInputTokens,
          totalOutputTokens: agentOutputTokens,
          totalCachedInputTokens: agentCachedInputTokens,
          totalTokens: agentTokens,
          averageInputTokensPerSession:
            agentSessionsCount > 0 ? Math.round(agentInputTokens / agentSessionsCount) : 0,
          averageOutputTokensPerSession:
            agentSessionsCount > 0 ? Math.round(agentOutputTokens / agentSessionsCount) : 0,
          averageCachedInputTokensPerSession:
            agentSessionsCount > 0 ? Math.round(agentCachedInputTokens / agentSessionsCount) : 0,
          averageTokensPerSession:
            agentSessionsCount > 0 ? Math.round(agentTokens / agentSessionsCount) : 0,
          averageDurationMs:
            agentSessionsCount > 0 ? Math.round(agentDurationMs / agentSessionsCount) : 0,
          totalDurationMs: agentDurationMs,
        };
      });

      const toolItems = toolRows.map((row) => {
        const totalCalls = this.toAggregateNumber(row.totalCalls);
        const errorCalls = this.toAggregateNumber(row.errorCalls);
        const successCalls = Math.max(0, totalCalls - errorCalls);
        return {
          toolName: String(row._id ?? 'unknown'),
          totalCalls,
          errorCalls,
          successCalls,
          errorRate: totalCalls > 0 ? errorCalls / totalCalls : 0,
        };
      });
      const toolTotals = {
        totalCalls: toolItems.reduce((sum, item) => sum + item.totalCalls, 0),
        errorCalls: toolItems.reduce((sum, item) => sum + item.errorCalls, 0),
        successCalls: toolItems.reduce((sum, item) => sum + item.successCalls, 0),
        errorRate: 0,
      };
      toolTotals.errorRate = toolTotals.totalCalls > 0
        ? toolTotals.errorCalls / toolTotals.totalCalls
        : 0;

      return {
        recentSessions: recentSessions.map((session) => ({
          sessionId: session.sessionId,
          agentName: session.agentName,
          status: session.status,
          startedAt: this.toAggregateDate(session.startedAt),
          durationMs: this.toAggregateNumber(session.durationMs),
          totalEvents: this.toAggregateNumber(session.totalEvents),
          totalTokens:
            this.toAggregateNumber(session.totalInputTokens)
            + this.toAggregateNumber(session.totalOutputTokens),
        })),
        recentAgents: agents
          .slice()
          .sort((a, b) => (b.latestSessionAt?.getTime() ?? 0) - (a.latestSessionAt?.getTime() ?? 0))
          .slice(0, 20),
        recentAgentsTotal: agents.length,
        analytics: {
          totals,
          tools: {
            totals: toolTotals,
            items: toolItems,
          },
          statuses: statusRows.map((row) => ({
            status: String(row._id ?? 'unknown'),
            count: this.toAggregateNumber(row.count),
          })),
          models: modelRows.map((row) => ({
            model: String(row._id ?? 'unknown'),
            sessionsCount: this.toAggregateNumber(row.sessionsCount),
          })),
          agents: agents
            .slice()
            .sort(
              (a, b) =>
                b.totalTokens - a.totalTokens
                || b.sessionsCount - a.sessionsCount
                || a.name.localeCompare(b.name),
            ),
          daily: dailyRows.map((row) => {
            const daySessionsCount = this.toAggregateNumber(row.sessionsCount);
            const dayDurationMs = this.toAggregateNumber(row.totalDurationMs);
            return {
              date: String(row._id ?? ''),
              sessionsCount: daySessionsCount,
              totalEvents: this.toAggregateNumber(row.totalEvents),
              totalTokens: this.toAggregateNumber(row.totalTokens),
              averageDurationMs:
                daySessionsCount > 0 ? Math.round(dayDurationMs / daySessionsCount) : 0,
              totalDurationMs: dayDurationMs,
            };
          }).slice(-30),
        },
      };
    }

    async listAgentTracingThreads(
      filters?: Record<string, unknown>,
      projectId?: string,
    ): Promise<{ threads: Array<Record<string, unknown>>; total: number }> {
      let result = await this.listAgentTracingThreadsFromCollection(filters, projectId);

      if (result.total > 0) {
        return result;
      }

      const db = this.getTenantDb();
      const sessionMatch: Record<string, unknown> = {
        threadId: { $type: 'string', $ne: '' },
        ...this.buildProjectScopeFilter(projectId),
      };

      if (typeof filters?.threadId === 'string' && filters.threadId.trim()) {
        sessionMatch.threadId = {
          $regex: this.escapeRegex(filters.threadId.trim()),
          $options: 'i',
        };
      }

      const hasThreadedSessions = await db
        .collection(COLLECTIONS.agentTracingSessions)
        .countDocuments(sessionMatch, { limit: 1 });

      if (hasThreadedSessions > 0) {
        this.triggerAgentTracingThreadBackfill(projectId);
        result = await this.aggregateAgentTracingThreadsFromSessions(filters, projectId);
      }

      return result;
    }

    // ── Event operations ─────────────────────────────────────────────

    async createAgentTracingEvent(
      event: Omit<IAgentTracingEvent, '_id' | 'createdAt'>,
    ): Promise<IAgentTracingEvent> {
      const db = this.getTenantDb();
      const eventData = {
        ...event,
        createdAt: new Date(),
      };
      const result = await db
        .collection(COLLECTIONS.agentTracingEvents)
        .insertOne(eventData);
      return {
        ...eventData,
        _id: result.insertedId.toString(),
      };
    }

    async listAgentTracingEvents(
      sessionId: string,
      projectId?: string,
      options?: {
        projection?: Record<string, 0 | 1>;
      },
    ): Promise<IAgentTracingEvent[]> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const projection = withKeptShapeProjection(options?.projection);
      const events = await db
        .collection<IAgentTracingEvent>(COLLECTIONS.agentTracingEvents)
        .find(
          projectId ? { sessionId, projectId } : { sessionId },
          projection ? { projection } : undefined,
        )
        .sort({ sequence: 1, timestamp: 1 })
        .toArray();

      return events.map((event: IAgentTracingEvent) => withKeptShape({
        ...event,
        _id: event._id?.toString(),
      }, options?.projection));
    }

    async getAgentTracingWaitState(
      sessionId: string,
      projectId?: string,
    ): Promise<{ latestStatus?: string; latestHumanStatus?: string }> {
      await this.ensureTracingIndexes();
      const events = this.getTenantDb().collection<IAgentTracingEvent>(COLLECTIONS.agentTracingEvents);
      const scope = projectId ? { sessionId, projectId } : { sessionId };
      const latest = async (extra: Record<string, unknown>): Promise<string | undefined> => {
        const doc = await events.findOne({ ...scope, ...extra }, { projection: { status: 1 }, sort: { sequence: -1, timestamp: -1 } });
        return doc?.status ?? undefined;
      };
      return {
        latestStatus: await latest({}),
        latestHumanStatus: await latest({ type: { $in: ['tool_approval', 'user_question'] } }),
      };
    }

    async findAgentTracingEventById(
      sessionId: string,
      eventId: string,
      projectId?: string,
    ): Promise<IAgentTracingEvent | null> {
      await this.ensureTracingIndexes();
      const db = this.getTenantDb();
      const scoped = projectId ? { sessionId, projectId } : { sessionId };
      const query: Record<string, unknown> = {
        ...scoped,
        $or: [{ id: eventId }],
      };

      if (/^[a-f0-9]{24}$/i.test(eventId)) {
        query.$or = [...(query.$or as Array<Record<string, unknown>>), { _id: new ObjectId(eventId) }];
      }

      const event = await db
        .collection<IAgentTracingEvent>(COLLECTIONS.agentTracingEvents)
        .findOne(query);

      if (!event) {
        return null;
      }

      return withKeptShape({
        ...event,
        _id: event._id?.toString(),
      });
    }

    async updateAgentTracingEvent(
      sessionId: string,
      eventId: string,
      data: Partial<Pick<IAgentTracingEvent, 'finishReason' | 'reasoningTokens' | 'metadata'>>,
      projectId?: string,
    ): Promise<IAgentTracingEvent | null> {
      const db = this.getTenantDb();
      const scoped = projectId ? { sessionId, projectId } : { sessionId };
      const query: Record<string, unknown> = {
        ...scoped,
        $or: [{ id: eventId }],
      };

      if (/^[a-f0-9]{24}$/i.test(eventId)) {
        query.$or = [...(query.$or as Array<Record<string, unknown>>), { _id: new ObjectId(eventId) }];
      }

      const updateData: Partial<IAgentTracingEvent> = {};
      if (data.finishReason !== undefined) updateData.finishReason = data.finishReason;
      if (data.reasoningTokens !== undefined) updateData.reasoningTokens = data.reasoningTokens;
      if (data.metadata !== undefined) updateData.metadata = data.metadata;

      const collection = db.collection<IAgentTracingEvent>(COLLECTIONS.agentTracingEvents);

      if (Object.keys(updateData).length === 0) {
        const event = await collection.findOne(query);
        return event ? withKeptShape({ ...event, _id: event._id?.toString() }) : null;
      }

      const result = await collection.findOneAndUpdate(
        query,
        { $set: updateData },
        { returnDocument: 'after' },
      );

      if (!result) return null;

      return withKeptShape({
        ...result,
        _id: result._id.toString(),
      });
    }

    async deleteAgentTracingEvents(sessionId: string, projectId?: string): Promise<number> {
      const db = this.getTenantDb();
      const result = await db
        .collection(COLLECTIONS.agentTracingEvents)
        .deleteMany(projectId ? { sessionId, projectId } : { sessionId });
      return result.deletedCount ?? 0;
    }

    // ── agent_tracing_daily (services/tracing/tracingDailyRollup.ts) ──

    async forEachAgentTracingSessionCreated(
      range: { from: Date; to: Date },
      onBatch: (sessions: AgentTracingSessionRollupFields[]) => Promise<void> | void,
    ): Promise<void> {
      await this.ensureTracingIndexes();
      // One cursor over the day (the createdAt retention index); the compactor needs no order.
      const cursor = this.getTenantDb()
        .collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions)
        .find({ createdAt: { $gte: range.from, $lt: range.to } }, { projection: ROLLUP_SESSION_PROJECTION })
        .batchSize(ROLLUP_SESSION_BATCH);
      try {
        let batch: AgentTracingSessionRollupFields[] = [];
        for await (const session of cursor) {
          batch.push(session as AgentTracingSessionRollupFields);
          if (batch.length >= ROLLUP_SESSION_BATCH) {
            await onBatch(batch);
            batch = [];
          }
        }
        if (batch.length > 0) await onBatch(batch);
      } finally {
        await cursor.close();
      }
    }

    async getEarliestAgentTracingSessionCreatedAt(): Promise<Date | null> {
      await this.ensureTracingIndexes();
      const first = await this.getTenantDb()
        .collection<IAgentTracingSession>(COLLECTIONS.agentTracingSessions)
        .find({ createdAt: { $type: 'date' } }, { projection: { createdAt: 1 } })
        .sort({ createdAt: 1 })
        .limit(1)
        .next();
      return first?.createdAt instanceof Date ? first.createdAt : null;
    }

    async replaceAgentTracingDailyDay(day: string, rows: IAgentTracingDailyRow[]): Promise<void> {
      await this.ensureTracingIndexes();
      const collection = this.getTenantDb().collection(COLLECTIONS.agentTracingDaily);
      await collection.deleteMany({ day });
      // Ordered: the day's marker, last, is written only once every other row is.
      // (string ids: the driver's default schema types `_id` as an ObjectId)
      if (rows.length > 0) await collection.insertMany(rows.map((row) => ({ ...row })) as never[], { ordered: true });
    }

    async getAgentTracingDailyCoverage(options?: { settledBefore?: Date }): Promise<Date | null> {
      await this.ensureTracingIndexes();
      const filter: Record<string, unknown> = { kind: 'day' };
      if (options?.settledBefore) filter.compactedAtMs = { $lte: options.settledBefore.getTime() };
      const latest = await this.getTenantDb()
        .collection(COLLECTIONS.agentTracingDaily)
        .find(filter, { projection: { day: 1 } })
        .sort({ day: -1 })
        .limit(1)
        .next();
      return dayAfter(latest?.day);
    }

    async aggregateAgentTracingDaily(query: AgentTracingDailyQuery): Promise<IAgentTracingDailyGroup[]> {
      await this.ensureTracingIndexes();
      const groupBy = agentTracingDailyGroupFields(query);
      const match: Record<string, unknown> = { kind: query.kind, day: { $lt: query.beforeDay } };
      if (query.projectId !== undefined) match.projectId = query.projectId;
      if (query.startFromDay || query.startToDay) {
        match.startDay = {
          ...(query.startFromDay ? { $gte: query.startFromDay } : {}),
          ...(query.startToDay ? { $lte: query.startToDay } : {}),
        };
      }
      if (query.agentName !== undefined) match.agentName = query.agentName;
      if (query.key !== undefined) match.key = query.key;
      if (query.excludeFlowOwned) match.flowOwned = { $ne: true };

      const group: Record<string, unknown> = {
        _id: groupBy.length > 0 ? Object.fromEntries(groupBy.map((field) => [field, `$${field}`])) : null,
        lastActivityMs: { $max: '$lastActivityMs' },
      };
      for (const counter of AGENT_TRACING_DAILY_COUNTERS) group[counter] = { $sum: `$${counter}` };

      const rows = await this.getTenantDb()
        .collection(COLLECTIONS.agentTracingDaily)
        .aggregate<Record<string, unknown> & { _id: Record<string, unknown> | null }>([{ $match: match }, { $group: group }])
        .toArray();
      return rows
        .map(({ _id, ...sums }) => toAgentTracingDailyGroup({ ...sums, ...(_id ?? {}) }, groupBy))
        .filter((row) => row !== null);
    }
  };
}

/** The session fields the compactor reads. */
const ROLLUP_SESSION_PROJECTION = {
  _id: 0, sessionId: 1, projectId: 1, agentName: 1, agentVersion: 1, agentModel: 1, source: 1, status: 1, metadata: 1,
  startedAt: 1, createdAt: 1, durationMs: 1, modelsUsed: 1, toolsUsed: 1, totalEvents: 1, totalInputTokens: 1,
  totalOutputTokens: 1, totalCachedInputTokens: 1, totalReasoningTokens: 1, errorEvents: 1, toolErrors: 1,
  aiErrors: 1, truncatedEvents: 1,
} as const;
const ROLLUP_SESSION_BATCH = 1000;
