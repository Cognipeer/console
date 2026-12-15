/**
 * SQLite Provider – Agent operations mixin
 *
 * Includes agent CRUD and conversation management.
 */

import type {
  IAgent,
  AgentStatus,
  AgentSessionRuntimeStatus,
  IAgentConversation,
  IAgentConversationActivityRow,
  IAgentConversationListItem,
  IAgentConversationMessage,
  IAgentConversationMessageTally,
  IAgentConversationSearchHit,
  IAgentConversationMessageHit,
  IAgentConversationState,
  IAgentConversationStoredMessage,
  IAgentConversationWithMessages,
  IAgentPendingAction,
  IAgentMessageFeedback,
  AgentMessageFeedbackFilter,
  AgentMessageFeedbackTotals,
  AgentFeedbackReason,
  IAgentSessionEvent,
  IAgentVersion,
  NewAgentSessionEvent,
} from '../provider.interface';
import { AgentSessionEventSeqConflictError } from '../provider/errors';
import { boundMessageSearch, findConversationSearchMatch, normalizeConversationSearch, toLikePattern } from '../provider/conversationSearch';
import type Database from 'better-sqlite3';
import {
  ConversationMergingError, inlineTranscriptCost, MESSAGE_COLUMNS, MESSAGE_VALUES, MessageStoreAlreadyPresentError, messageFromRow, messageIso,
  messageRow, prependedMessageIds, storedMessage, transcriptHeadComplete, transcriptHeadTaken,
} from '../provider/messageRows';
import { isPersonOwnerKey, ownerKeyOfAgent, personOwnerKey } from '../provider/ownerKeys';
import type { Constructor, SqliteRow } from './types';
import { clampLimit, clampSkip, sqlLimit, sqlLimitOffset } from '../provider/paging';
import { SQLiteProviderBase, TABLES } from './base';


/** The SET list and parameters of an agent write (`updateAgent`, `updateAgentIfRevision`): the fields `data` names and `updatedAt`. */
function agentWriteSets(
  data: Partial<Omit<IAgent, 'tenantId' | 'key' | 'createdBy'>>,
  now: string,
  toJson: (value: unknown) => string,
): { sets: string[]; params: Record<string, unknown> } {
  const sets: string[] = ['updatedAt = @updatedAt'];
  const params: Record<string, unknown> = { updatedAt: now };

  if (data.name !== undefined) { sets.push('name = @name'); params.name = data.name; }
  if (data.description !== undefined) { sets.push('description = @description'); params.description = data.description; }
  if (data.config !== undefined) { sets.push('config = @config'); params.config = toJson(data.config); }
  if (data.status !== undefined) { sets.push('status = @status'); params.status = data.status; }
  if (data.publishedVersion !== undefined) { sets.push('publishedVersion = @publishedVersion'); params.publishedVersion = data.publishedVersion; }
  if (data.latestVersion !== undefined) { sets.push('latestVersion = @latestVersion'); params.latestVersion = data.latestVersion; }
  if (data.metadata !== undefined) { sets.push('metadata = @metadata'); params.metadata = toJson(data.metadata); }
  if (data.updatedBy !== undefined) { sets.push('updatedBy = @updatedBy'); params.updatedBy = data.updatedBy; }
  if (data.projectId !== undefined) { sets.push('projectId = @projectId'); params.projectId = data.projectId; }
  if (data.owner !== undefined) {
    sets.push('owner = @owner', 'ownerFlowId = @ownerFlowId');
    params.owner = data.owner ? toJson(data.owner) : null;
    params.ownerFlowId = ownerKeyOfAgent(data.owner);
  }
  return { sets, params };
}

/** Candidate rows `hasAgentRoomRotationFields` parses at a time. */
const ROTATION_SCAN_PAGE = 100;

export function AgentMixin<TBase extends Constructor<SQLiteProviderBase>>(Base: TBase) {
  return class AgentOps extends Base {
    // ── Agent CRUD ───────────────────────────────────────────────

    async createAgent(
      agent: Omit<IAgent, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IAgent> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.agents}
        (id, tenantId, projectId, key, name, description, config, status,
         publishedVersion, latestVersion, metadata, ownerFlowId, owner, createdBy, updatedBy, createdAt, updatedAt)
        VALUES (@id, @tenantId, @projectId, @key, @name, @description, @config, @status,
         @publishedVersion, @latestVersion, @metadata, @ownerFlowId, @owner, @createdBy, @updatedBy, @createdAt, @updatedAt)
      `).run({
        id,
        tenantId: agent.tenantId,
        projectId: agent.projectId,
        key: agent.key,
        name: agent.name,
        description: agent.description ?? null,
        config: this.toJson(agent.config),
        status: agent.status,
        publishedVersion: agent.publishedVersion ?? null,
        latestVersion: agent.latestVersion ?? null,
        metadata: this.toJson(agent.metadata ?? {}),
        ownerFlowId: ownerKeyOfAgent(agent.owner),
        owner: agent.owner ? this.toJson(agent.owner) : null,
        createdBy: agent.createdBy,
        updatedBy: agent.updatedBy ?? null,
        createdAt: now,
        updatedAt: now,
      });

      return { ...agent, _id: id, createdAt: new Date(now), updatedAt: new Date(now) };
    }

    async updateAgent(
      id: string,
      data: Partial<Omit<IAgent, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<IAgent | null> {
      const db = this.getTenantDb();
      const { sets, params } = agentWriteSets(data, this.now(), (value) => this.toJson(value));
      db.prepare(`UPDATE ${TABLES.agents} SET ${sets.join(', ')} WHERE id = @id`).run({ ...params, id });
      return this.findAgentById(id);
    }

    async updateAgentIfRevision(
      id: string,
      expectedRevision: string | null,
      data: Partial<Omit<IAgent, 'tenantId' | 'key' | 'createdBy'>>,
    ): Promise<boolean> {
      const db = this.getTenantDb();
      const { sets, params } = agentWriteSets(data, this.now(), (value) => this.toJson(value));
      // One statement: the revision is compared and the fields written with nothing in between.
      return db.prepare(
        `UPDATE ${TABLES.agents} SET ${sets.join(', ')} WHERE id = @id AND json_extract(metadata, '$.revision') IS @expectedRevision`,
      ).run({ ...params, id, expectedRevision }).changes === 1;
    }

    async deleteAgent(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      return db.prepare(`DELETE FROM ${TABLES.agents} WHERE id = @id`).run({ id }).changes === 1;
    }

    async findAgentById(id: string): Promise<IAgent | null> {
      const db = this.getTenantDb();
      const row = db.prepare(`SELECT * FROM ${TABLES.agents} WHERE id = @id`).get({ id }) as SqliteRow | undefined;
      return row ? this.mapAgent(row) : null;
    }

    async findAgentByKey(key: string, projectId?: string): Promise<IAgent | null> {
      const db = this.getTenantDb();
      let sql = `SELECT * FROM ${TABLES.agents} WHERE key = @key`;
      const params: Record<string, unknown> = { key };
      if (projectId !== undefined) { sql += ' AND projectId = @projectId'; params.projectId = projectId; }
      const row = db.prepare(sql).get(params) as SqliteRow | undefined;
      return row ? this.mapAgent(row) : null;
    }

    async listAgents(filters?: {
      projectId?: string;
      status?: AgentStatus;
      search?: string;
      owned?: 'include' | 'only';
      ownerFlowId?: string;
      ownerUserId?: string;
    }): Promise<IAgent[]> {
      const db = this.getTenantDb();
      const conditions: string[] = [];
      const params: Record<string, unknown> = {};

      // Hidden agents owned by a flow node or a person are not part of the agents users manage unless asked for.
      // `ownerFlowId` holds the owner key (provider/ownerKeys.ts): a flow id, or `person:<userId>`.
      const ownerKey = filters?.ownerFlowId ?? (filters?.ownerUserId !== undefined ? personOwnerKey(filters.ownerUserId) : undefined);
      const owned = ownerKey !== undefined ? 'only' : filters?.owned;
      if (owned === 'only') conditions.push('ownerFlowId IS NOT NULL');
      else if (owned !== 'include') conditions.push('ownerFlowId IS NULL');
      if (ownerKey !== undefined) { conditions.push('ownerFlowId = @ownerFlowId'); params.ownerFlowId = ownerKey; }
      // A person's key given as a flow id matches nothing (a person's agents are asked for with `ownerUserId`).
      if (filters?.ownerFlowId !== undefined && isPersonOwnerKey(filters.ownerFlowId)) conditions.push('1 = 0');

      if (filters?.projectId !== undefined) { conditions.push('projectId = @projectId'); params.projectId = filters.projectId; }
      if (filters?.status) { conditions.push('status = @status'); params.status = filters.status; }
      if (filters?.search) {
        conditions.push(this.likeAny(['name', 'key', 'description'], '@search'));
        params.search = this.likePattern(filters.search);
      }

      const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
      const rows = db.prepare(`SELECT * FROM ${TABLES.agents} ${where} ORDER BY createdAt DESC`).all(params) as SqliteRow[];
      return rows.map((r) => this.mapAgent(r));
    }

    async countAgents(projectId?: string, options?: { owned?: 'include' }): Promise<number> {
      const db = this.getTenantDb();
      const conditions: string[] = [];
      const params: Record<string, unknown> = {};
      if (projectId !== undefined) { conditions.push('projectId = @projectId'); params.projectId = projectId; }
      if (options?.owned !== 'include') conditions.push('ownerFlowId IS NULL');
      const sql = `SELECT COUNT(*) as cnt FROM ${TABLES.agents}${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}`;
      const row = db.prepare(sql).get(params) as SqliteRow;
      return Number(row.cnt) || 0;
    }

    async listOwnedAgentKeys(projectId?: string): Promise<string[]> {
      const db = this.getTenantDb();
      const params: Record<string, unknown> = {};
      let sql = `SELECT key FROM ${TABLES.agents} WHERE ownerFlowId IS NOT NULL`;
      if (projectId !== undefined) { sql += ' AND projectId = @projectId'; params.projectId = projectId; }
      return (db.prepare(sql).all(params) as SqliteRow[]).map((row) => String(row.key));
    }

    // ── Agent Version operations ─────────────────────────────────

    async createAgentVersion(
      version: Omit<IAgentVersion, '_id' | 'createdAt'>,
    ): Promise<IAgentVersion> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.agentVersions}
        (id, tenantId, projectId, agentId, agentKey, version, snapshot,
         changelog, publishedBy, createdAt)
        VALUES (@id, @tenantId, @projectId, @agentId, @agentKey, @version, @snapshot,
         @changelog, @publishedBy, @createdAt)
      `).run({
        id,
        tenantId: version.tenantId,
        projectId: version.projectId,
        agentId: version.agentId,
        agentKey: version.agentKey,
        version: version.version,
        snapshot: this.toJson(version.snapshot),
        changelog: version.changelog ?? null,
        publishedBy: version.publishedBy,
        createdAt: now,
      });

      return { ...version, _id: id, createdAt: new Date(now) };
    }

    async findAgentVersion(
      agentId: string,
      version: number,
    ): Promise<IAgentVersion | null> {
      const db = this.getTenantDb();
      const row = db.prepare(
        `SELECT * FROM ${TABLES.agentVersions} WHERE agentId = @agentId AND version = @version`,
      ).get({ agentId, version }) as SqliteRow | undefined;
      return row ? this.mapAgentVersion(row) : null;
    }

    async findLatestAgentVersion(
      agentId: string,
    ): Promise<IAgentVersion | null> {
      const db = this.getTenantDb();
      const row = db.prepare(
        `SELECT * FROM ${TABLES.agentVersions} WHERE agentId = @agentId ORDER BY version DESC LIMIT 1`,
      ).get({ agentId }) as SqliteRow | undefined;
      return row ? this.mapAgentVersion(row) : null;
    }

    async listAgentVersions(
      agentId: string,
      options?: { limit?: number; skip?: number },
    ): Promise<{ versions: IAgentVersion[]; total: number }> {
      const db = this.getTenantDb();
      const countRow = db.prepare(
        `SELECT COUNT(*) as cnt FROM ${TABLES.agentVersions} WHERE agentId = @agentId`,
      ).get({ agentId }) as SqliteRow;
      const total = Number(countRow.cnt) || 0;

      const sql = `SELECT * FROM ${TABLES.agentVersions} WHERE agentId = @agentId ORDER BY version DESC`
        + sqlLimitOffset(sqlLimit(options?.limit, 0), clampSkip(options?.skip));

      const rows = db.prepare(sql).all({ agentId }) as SqliteRow[];
      const versions = rows.map((r) => this.mapAgentVersion(r));
      return { versions, total };
    }

    // ── Agent Conversation operations ────────────────────────────

    async createAgentConversation(
      conversation: Omit<IAgentConversation, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<IAgentConversation> {
      const db = this.getTenantDb();
      const id = this.newId();
      const now = this.now();

      db.prepare(`
        INSERT INTO ${TABLES.agentConversations}
        (id, tenantId, projectId, agentKey, title, messageCount, metadata, createdBy, createdAt, updatedAt,
         runtimeStatus, stopReason, pendingActionIds, lastEventSeq, budget, spentUsd,
         scopeKind, scopeSubject, ownerUserId)
        VALUES (@id, @tenantId, @projectId, @agentKey, @title, 0, @metadata, @createdBy, @createdAt, @updatedAt,
         @runtimeStatus, @stopReason, @pendingActionIds, @lastEventSeq, @budget, @spentUsd,
         @scopeKind, @scopeSubject, @ownerUserId)
      `).run({
        id,
        tenantId: conversation.tenantId,
        projectId: conversation.projectId,
        agentKey: conversation.agentKey,
        title: conversation.title ?? null,
        metadata: this.toJson(conversation.metadata ?? {}),
        createdBy: conversation.createdBy,
        createdAt: now,
        updatedAt: now,
        runtimeStatus: conversation.runtimeStatus ?? null,
        stopReason: conversation.stopReason ?? null,
        pendingActionIds: conversation.pendingActionIds ? this.toJson(conversation.pendingActionIds) : null,
        lastEventSeq: conversation.lastEventSeq ?? null,
        budget: conversation.budget ? this.toJson(conversation.budget) : null,
        spentUsd: conversation.spentUsd ?? null,
        scopeKind: conversation.scopeKind ?? null,
        scopeSubject: conversation.scopeSubject ?? null,
        ownerUserId: conversation.ownerUserId ?? null,
      });

      const { lastMessageAt: _last, ...fields } = conversation;
      void _last;
      return { ...fields, _id: id, messageCount: 0, createdAt: new Date(now), updatedAt: new Date(now) };
    }

    async updateAgentConversation(
      id: string,
      data: Partial<Omit<IAgentConversation, 'tenantId' | 'agentKey' | 'createdBy'>>,
    ): Promise<IAgentConversation | null> {
      const db = this.getTenantDb();
      const now = this.now();
      const sets: string[] = ['updatedAt = @updatedAt'];
      const params: Record<string, unknown> = { id, updatedAt: now };

      if (data.title !== undefined) { sets.push('title = @title'); params.title = data.title; }
      if (data.metadata !== undefined) { sets.push('metadata = @metadata'); params.metadata = this.toJson(data.metadata); }
      if (data.runtimeStatus !== undefined) { sets.push('runtimeStatus = @runtimeStatus'); params.runtimeStatus = data.runtimeStatus; }
      if (data.stopReason !== undefined) { sets.push('stopReason = @stopReason'); params.stopReason = data.stopReason; }
      if (data.pendingActionIds !== undefined) { sets.push('pendingActionIds = @pendingActionIds'); params.pendingActionIds = this.toJson(data.pendingActionIds); }
      if (data.lastEventSeq !== undefined) { sets.push('lastEventSeq = @lastEventSeq'); params.lastEventSeq = data.lastEventSeq; }
      if (data.budget !== undefined) { sets.push('budget = @budget'); params.budget = data.budget ? this.toJson(data.budget) : null; }
      if (data.spentUsd !== undefined) { sets.push('spentUsd = @spentUsd'); params.spentUsd = data.spentUsd; }
      for (const key of ['scopeKind', 'scopeSubject', 'ownerUserId'] as const) {
        if (data[key] !== undefined) { sets.push(`${key} = @${key}`); params[key] = data[key] ?? null; }
      }

      db.prepare(`UPDATE ${TABLES.agentConversations} SET ${sets.join(', ')} WHERE id = @id`).run(params);
      return this.findAgentConversationById(id);
    }

    async setAgentConversationTitleIf(id: string, title: string, expected: string | null): Promise<boolean> {
      // One statement: the check and the write cannot be separated by another writer (`IS` also matches NULL).
      const result = this.getTenantDb()
        .prepare(`UPDATE ${TABLES.agentConversations} SET title = @title, updatedAt = @updatedAt WHERE id = @id AND title IS @expected`)
        .run({ id, title, expected, updatedAt: this.now() });
      return result.changes > 0;
    }

    async updateAgentConversationRuntime(
      id: string,
      patch: Partial<Pick<IAgentConversation, 'runtimeStatus' | 'stopReason' | 'pendingActionIds' | 'lastEventSeq' | 'budget' | 'spentUsd' | 'runtimeTurnId' | 'transcriptHash'>>,
      options?: { onlyIfTurn?: string },
    ): Promise<boolean> {
      const sets: string[] = [];
      const params: Record<string, unknown> = { id };
      if (patch.runtimeStatus !== undefined) { sets.push('runtimeStatus = @runtimeStatus'); params.runtimeStatus = patch.runtimeStatus; }
      if (patch.stopReason !== undefined) { sets.push('stopReason = @stopReason'); params.stopReason = patch.stopReason; }
      if (patch.pendingActionIds !== undefined) { sets.push('pendingActionIds = @pendingActionIds'); params.pendingActionIds = this.toJson(patch.pendingActionIds); }
      if (patch.lastEventSeq !== undefined) { sets.push('lastEventSeq = @lastEventSeq'); params.lastEventSeq = patch.lastEventSeq; }
      if (patch.budget !== undefined) { sets.push('budget = @budget'); params.budget = patch.budget ? this.toJson(patch.budget) : null; }
      if (patch.spentUsd !== undefined) { sets.push('spentUsd = @spentUsd'); params.spentUsd = patch.spentUsd; }
      if (patch.runtimeTurnId !== undefined) { sets.push('runtimeTurnId = @runtimeTurnId'); params.runtimeTurnId = patch.runtimeTurnId; }
      if (patch.transcriptHash !== undefined) { sets.push('transcriptHash = @transcriptHash'); params.transcriptHash = patch.transcriptHash; }
      if (sets.length === 0) return true;
      // One statement, so "is it still my turn?" and the write cannot be separated by another writer. A room the merge
      // has fenced takes no runtime write: no turn starts or settles there (`false`).
      let where = 'id = @id AND mergingInto IS NULL';
      if (options?.onlyIfTurn !== undefined) {
        where += ' AND (runtimeTurnId IS NULL OR runtimeTurnId = @onlyIfTurn)';
        params.onlyIfTurn = options.onlyIfTurn;
      }
      const result = this.getTenantDb().prepare(`UPDATE ${TABLES.agentConversations} SET ${sets.join(', ')} WHERE ${where}`).run(params);
      return result.changes > 0;
    }

    async findAgentConversationTurnOwner(id: string): Promise<string | null> {
      const row = this.getTenantDb()
        .prepare(`SELECT runtimeTurnId FROM ${TABLES.agentConversations} WHERE id = @id`)
        .get({ id }) as { runtimeTurnId?: string | null } | undefined;
      return row?.runtimeTurnId ? String(row.runtimeTurnId) : null;
    }

    async addAgentConversationSpend(id: string, change: { addUsd?: number; atLeastUsd?: number }): Promise<void> {
      const addUsd = typeof change.addUsd === 'number' && Number.isFinite(change.addUsd) ? Math.max(0, change.addUsd) : 0;
      const atLeastUsd = typeof change.atLeastUsd === 'number' && Number.isFinite(change.atLeastUsd) ? Math.max(0, change.atLeastUsd) : 0;
      if (addUsd === 0 && atLeastUsd === 0) return;
      const db = this.getTenantDb();
      // One transaction: SQLite serializes it, so concurrent spends cannot interleave a read and a write. An inline
      // transcript (until the migration has run) is part of the floor.
      db.transaction(() => {
        const row = db.prepare(`SELECT messages FROM ${TABLES.agentConversations} WHERE id = @id`).get({ id }) as SqliteRow | undefined;
        if (!row) return;
        const floor = Math.max(atLeastUsd, inlineTranscriptCost(this.parseJson<unknown>(row.messages, [])));
        db.prepare(`UPDATE ${TABLES.agentConversations} SET spentUsd = MAX(COALESCE(spentUsd, 0), @floor) + @addUsd WHERE id = @id`)
          .run({ id, addUsd, floor });
      })();
    }

    async addAgentConversationRestriction(id: string, tags: string[]): Promise<void> {
      const clean = [...new Set(tags.filter((tag) => typeof tag === 'string' && tag.length > 0))];
      if (clean.length === 0) return;
      // One statement, so two writers that mark at the same time both land.
      this.getTenantDb().prepare(
        `UPDATE ${TABLES.agentConversations} SET kbRestricted = (
           SELECT json_group_array(value) FROM (
             SELECT value FROM json_each(COALESCE(kbRestricted, '[]'))
             UNION SELECT value FROM json_each(@tags)
             ORDER BY value
           )
         ) WHERE id = @id`,
      ).run({ id, tags: JSON.stringify(clean) });
    }

    async findRestrictedAgentConversations(ids: string[]): Promise<Array<Pick<IAgentConversation, '_id' | 'createdBy' | 'kbRestricted'>>> {
      const unique = [...new Set(ids)].filter((id) => typeof id === 'string' && id.length > 0);
      if (unique.length === 0) return [];
      const params: Record<string, unknown> = {};
      const names = unique.map((id, i) => { params[`id${i}`] = id; return `@id${i}`; });
      const rows = this.getTenantDb().prepare(
        `SELECT id, createdBy, kbRestricted FROM ${TABLES.agentConversations}
         WHERE id IN (${names.join(', ')}) AND kbRestricted IS NOT NULL AND json_array_length(kbRestricted) > 0`,
      ).all(params) as SqliteRow[];
      return rows.map((row) => ({
        _id: String(row.id),
        createdBy: row.createdBy as string,
        kbRestricted: this.parseJson<string[]>(row.kbRestricted, []),
      }));
    }

    async deleteAgentConversation(id: string): Promise<boolean> {
      const db = this.getTenantDb();
      db.prepare(`DELETE FROM ${TABLES.agentConversationStates} WHERE conversationId = @id`).run({ id });
      // The session's event log and pending approvals die with it.
      db.prepare(`DELETE FROM ${TABLES.agentSessionEvents} WHERE conversationId = @id`).run({ id });
      db.prepare(`DELETE FROM ${TABLES.agentPendingActions} WHERE conversationId = @id`).run({ id });
      db.prepare(`DELETE FROM ${TABLES.agentMessageFeedback} WHERE conversationId = @id`).run({ id });
      db.prepare(`DELETE FROM ${TABLES.agentConversationMessages} WHERE conversationId = @id`).run({ id });
      return db.prepare(`DELETE FROM ${TABLES.agentConversations} WHERE id = @id`).run({ id }).changes === 1;
    }

    // ── Agent conversation messages ──────────────────────────────
    //
    // Every write of a conversation's message rows is one transaction that writes the conversation's row first, and
    // refuses a room the merge has fenced (`mergingInto`, ConversationMergingError).

    /** Whether the conversation takes message-store writes: false for no such conversation; throws for a fenced one. */
    private openForMessages(db: Database.Database, conversationId: string): boolean {
      const row = db.prepare(`SELECT mergingInto FROM ${TABLES.agentConversations} WHERE id = @id`).get({ id: conversationId }) as SqliteRow | undefined;
      if (!row) return false;
      if (row.mergingInto) throw new ConversationMergingError(conversationId);
      return true;
    }

    async appendAgentConversationMessages(
      conversationId: string,
      messages: IAgentConversationMessage[],
    ): Promise<IAgentConversationStoredMessage[]> {
      if (messages.length === 0) return [];
      const db = this.getTenantDb();
      const now = this.now();
      const count = messages.length;
      // One transaction: the places are taken on the conversation (the UPDATE locks its row) and the rows written
      // together, or neither. An inline transcript (until the migration has run) holds the first places: the
      // migration writes it there.
      const run = db.transaction(() => {
        const parent = db.prepare(`
          UPDATE ${TABLES.agentConversations}
          SET messageCount = MAX(
                COALESCE(messageCount, 0),
                CASE WHEN json_valid(messages) = 1 THEN json_array_length(messages) ELSE 0 END
              ) + @count,
              lastMessageAt = @lastMessageAt, updatedAt = @now
          WHERE id = @id AND mergingInto IS NULL
          RETURNING messageCount, tenantId, projectId
        `).get({ id: conversationId, count, lastMessageAt: messageIso(messages[count - 1].timestamp, now), now }) as SqliteRow | undefined;
        if (!parent) {
          this.openForMessages(db, conversationId);
          return [];
        }
        const start = Number(parent.messageCount) - count;
        const stored = messages.map((message, index) => storedMessage(conversationId, start + index, message, now));
        const insert = db.prepare(`INSERT INTO ${TABLES.agentConversationMessages} (${MESSAGE_COLUMNS}) VALUES (${MESSAGE_VALUES})`);
        for (const message of stored) {
          insert.run({ id: this.newId(), ...messageRow(conversationId, parent.tenantId, parent.projectId, message, now, (value) => this.toJson(value)) });
        }
        return stored;
      });
      return run();
    }

    async listAgentConversationMessages(
      conversationId: string,
      options: { fromSeq?: number; toSeq?: number; limit?: number; latest?: boolean } = {},
    ): Promise<IAgentConversationStoredMessage[]> {
      const conditions = ['conversationId = @conversationId'];
      const params: Record<string, unknown> = { conversationId };
      if (options.fromSeq !== undefined) { conditions.push('seq >= @fromSeq'); params.fromSeq = Math.max(0, Math.trunc(options.fromSeq)); }
      if (options.toSeq !== undefined) { conditions.push('seq < @toSeq'); params.toSeq = Math.trunc(options.toSeq); }
      let limit = '';
      if (options.limit !== undefined) { limit = 'LIMIT @limit'; params.limit = Math.max(1, Math.trunc(options.limit)); }
      const rows = this.getTenantDb().prepare(`
        SELECT * FROM ${TABLES.agentConversationMessages}
        WHERE ${conditions.join(' AND ')}
        ORDER BY seq ${options.latest ? 'DESC' : 'ASC'}
        ${limit}
      `).all(params) as SqliteRow[];
      if (options.latest) rows.reverse();
      return rows.map((row) => this.mapStoredMessage(row));
    }

    async findAgentConversationMessage(
      conversationId: string,
      ref: { seq: number } | { id: string },
    ): Promise<IAgentConversationStoredMessage | null> {
      const row = ('seq' in ref
        ? this.getTenantDb().prepare(`SELECT * FROM ${TABLES.agentConversationMessages} WHERE conversationId = @conversationId AND seq = @seq`)
          .get({ conversationId, seq: ref.seq })
        : this.getTenantDb().prepare(`SELECT * FROM ${TABLES.agentConversationMessages} WHERE conversationId = @conversationId AND messageId = @messageId`)
          .get({ conversationId, messageId: ref.id })) as SqliteRow | undefined;
      return row ? this.mapStoredMessage(row) : null;
    }

    async replaceAgentConversationMessage(
      conversationId: string,
      seq: number,
      message: IAgentConversationMessage,
    ): Promise<boolean> {
      const db = this.getTenantDb();
      const now = this.now();
      const run = db.transaction(() => {
        if (!this.openForMessages(db, conversationId)) return false;
        const current = db.prepare(`SELECT id, tenantId, projectId, createdAt, messageId FROM ${TABLES.agentConversationMessages} WHERE conversationId = @conversationId AND seq = @seq`)
          .get({ conversationId, seq }) as SqliteRow | undefined;
        if (!current) return false;
        // The message moved since it was read (a room merge put earlier messages before it): the one in its old place
        // is another message, which must not be overwritten.
        const ownId = (message as { id?: unknown }).id;
        if (typeof ownId === 'string' && ownId && ownId !== current.messageId
          && db.prepare(`SELECT 1 FROM ${TABLES.agentConversationMessages} WHERE conversationId = @conversationId AND messageId = @messageId`)
            .get({ conversationId, messageId: ownId })) return false;
        const row = messageRow(conversationId, current.tenantId, current.projectId, storedMessage(conversationId, seq, message, now), String(current.createdAt), (value) => this.toJson(value));
        const changed = db.prepare(`
          UPDATE ${TABLES.agentConversationMessages}
          SET messageId = @messageId, role = @role, content = @content, timestamp = @timestamp, tally = @tally, data = @data
          WHERE id = @id
        `).run({ ...row, id: current.id }).changes === 1;
        db.prepare(`UPDATE ${TABLES.agentConversations} SET updatedAt = @now WHERE id = @id`).run({ id: conversationId, now });
        return changed;
      });
      return run();
    }

    async truncateAgentConversationMessages(conversationId: string, fromSeq: number): Promise<number> {
      const db = this.getTenantDb();
      const from = Math.max(0, Math.trunc(fromSeq));
      const run = db.transaction(() => {
        if (!this.openForMessages(db, conversationId)) return 0;
        const removed = db.prepare(`DELETE FROM ${TABLES.agentConversationMessages} WHERE conversationId = @conversationId AND seq >= @from`)
          .run({ conversationId, from }).changes;
        const last = from > 0
          ? db.prepare(`SELECT timestamp FROM ${TABLES.agentConversationMessages} WHERE conversationId = @conversationId AND seq = @seq`)
            .get({ conversationId, seq: from - 1 }) as SqliteRow | undefined
          : undefined;
        db.prepare(`
          UPDATE ${TABLES.agentConversations}
          SET messageCount = MIN(COALESCE(messageCount, 0), @from), lastMessageAt = @lastMessageAt, updatedAt = @now
          WHERE id = @id
        `).run({ id: conversationId, from, lastMessageAt: last?.timestamp ?? null, now: this.now() });
        return removed;
      });
      return run();
    }

    async listAgentConversationMessageTallies(conversationIds: string[]): Promise<Record<string, IAgentConversationMessageTally[]>> {
      const ids = [...new Set(conversationIds.filter((id) => typeof id === 'string' && id.length > 0))];
      const out: Record<string, IAgentConversationMessageTally[]> = Object.fromEntries(ids.map((id) => [id, []]));
      if (ids.length === 0) return out;
      const params: Record<string, unknown> = {};
      const names = ids.map((id, i) => { params[`c${i}`] = id; return `@c${i}`; });
      const rows = this.getTenantDb().prepare(`
        SELECT conversationId, tally FROM ${TABLES.agentConversationMessages}
        WHERE conversationId IN (${names.join(', ')})
        ORDER BY conversationId, seq
      `).all(params) as SqliteRow[];
      for (const row of rows) {
        out[String(row.conversationId)]?.push(this.parseJson<IAgentConversationMessageTally>(row.tally, { role: '' }));
      }
      return out;
    }

    async prependAgentConversationMessages(
      conversationId: string,
      messages: Array<IAgentConversationMessage & { id?: string }>,
    ): Promise<number> {
      if (messages.length === 0) return 0;
      const db = this.getTenantDb();
      const now = this.now();
      const count = messages.length;
      const run = db.transaction(() => {
        if (!this.openForMessages(db, conversationId)) return 0;
        // Another run moved these messages already (two room merges at once, the other one first): none is written twice.
        const [first, last = first] = prependedMessageIds(messages);
        if (first && db.prepare(`SELECT 1 FROM ${TABLES.agentConversationMessages} WHERE conversationId = @conversationId AND (messageId = @first OR messageId = @last) LIMIT 1`)
          .get({ conversationId, first, last })) {
          throw new MessageStoreAlreadyPresentError(conversationId);
        }
        const parent = db.prepare(`SELECT tenantId, projectId, lastMessageAt FROM ${TABLES.agentConversations} WHERE id = @id`)
          .get({ id: conversationId }) as SqliteRow;
        const held = Number((db.prepare(`SELECT COUNT(*) AS n FROM ${TABLES.agentConversationMessages} WHERE conversationId = @conversationId`)
          .get({ conversationId }) as SqliteRow).n);
        // Up by `count` in two steps (to negative places, then to their new ones), so no step meets a place in use.
        db.prepare(`UPDATE ${TABLES.agentConversationMessages} SET seq = -seq - 1 WHERE conversationId = @conversationId AND seq >= 0`)
          .run({ conversationId });
        db.prepare(`UPDATE ${TABLES.agentConversationMessages} SET seq = -seq - 1 + @count WHERE conversationId = @conversationId AND seq < 0`)
          .run({ conversationId, count });
        const insert = db.prepare(`INSERT INTO ${TABLES.agentConversationMessages} (${MESSAGE_COLUMNS}) VALUES (${MESSAGE_VALUES})`);
        messages.forEach((message, seq) => {
          const stored = storedMessage(conversationId, seq, message, now);
          insert.run({ id: this.newId(), ...messageRow(conversationId, parent.tenantId, parent.projectId, stored, now, (value) => this.toJson(value)) });
        });
        const lastMessageAt = held > 0 && parent.lastMessageAt ? parent.lastMessageAt : messageIso(messages[count - 1].timestamp, now);
        db.prepare(`UPDATE ${TABLES.agentConversations} SET messageCount = @messageCount, lastMessageAt = @lastMessageAt WHERE id = @id`)
          .run({ id: conversationId, messageCount: held + count, lastMessageAt });
        return count;
      });
      return run();
    }

    async listInlineAgentConversationTranscripts(options: { afterId?: string; limit: number }): Promise<Array<{
      conversationId: string;
      messages: IAgentConversationMessage[];
    }>> {
      const rows = this.getTenantDb().prepare(`
        SELECT id, messages FROM ${TABLES.agentConversations}
        WHERE messages IS NOT NULL AND messages NOT IN ('', '[]', 'null') AND id > @after
        ORDER BY id
        LIMIT @limit
      `).all({ after: options.afterId ?? '', limit: Math.max(1, Math.trunc(options.limit)) }) as SqliteRow[];
      return rows.map((row) => ({
        conversationId: String(row.id),
        messages: this.parseJson<IAgentConversationMessage[]>(row.messages, []),
      }));
    }

    async placeAgentConversationTranscriptHead(
      conversationId: string,
      messages: Array<IAgentConversationMessage & { id: string }>,
      options: { dropInline?: { spentAtLeastUsd: number } } = {},
    ): Promise<{ written: number; complete: boolean; spendRaised: boolean }> {
      const db = this.getTenantDb();
      const now = this.now();
      const none = { written: 0, complete: false, spendRaised: false };
      const run = db.transaction(() => {
        if (!this.openForMessages(db, conversationId)) return none;
        const parent = db.prepare(`SELECT tenantId, projectId FROM ${TABLES.agentConversations} WHERE id = @id`)
          .get({ id: conversationId }) as SqliteRow;
        const readPlaces = () => db.prepare(`
          SELECT seq, messageId FROM ${TABLES.agentConversationMessages}
          WHERE conversationId = @conversationId AND seq >= 0 AND seq < @count
        `).all({ conversationId, count: messages.length }) as SqliteRow[];
        // A place that holds another message: the transcript is not this conversation's head; nothing is written.
        if (transcriptHeadTaken(messages, readPlaces())) return none;
        // A place that holds its message already (a run that stopped half way) keeps it; the rest go in.
        const insert = db.prepare(`INSERT INTO ${TABLES.agentConversationMessages} (${MESSAGE_COLUMNS}) VALUES (${MESSAGE_VALUES}) ON CONFLICT DO NOTHING`);
        let written = 0;
        messages.forEach((message, seq) => {
          const stored = storedMessage(conversationId, seq, message, now);
          written += insert.run({ id: this.newId(), ...messageRow(conversationId, parent.tenantId, parent.projectId, stored, now, (value) => this.toJson(value)) }).changes;
        });
        const complete = transcriptHeadComplete(messages, readPlaces());
        if (!complete || !options.dropInline || messages.length === 0) return { written, complete, spendRaised: false };
        // The inline copy goes in the same transaction: no edit or truncation of the transcript comes in between. An
        // append reads the places the inline transcript held either from it or from `messageCount`, and a turn's spend
        // reads its floor from it or from the total raised here.
        const floor = Number.isFinite(options.dropInline.spentAtLeastUsd) ? Math.max(0, options.dropInline.spentAtLeastUsd) : 0;
        const before = db.prepare(`SELECT spentUsd FROM ${TABLES.agentConversations} WHERE id = @id`).get({ id: conversationId }) as SqliteRow;
        db.prepare(`
          UPDATE ${TABLES.agentConversations}
          SET messages = '[]', messageCount = MAX(COALESCE(messageCount, 0), @messageCount),
              lastMessageAt = COALESCE(lastMessageAt, @lastMessageAt), spentUsd = MAX(COALESCE(spentUsd, 0), @floor)
          WHERE id = @id
        `).run({ id: conversationId, messageCount: messages.length, lastMessageAt: messageIso(messages[messages.length - 1].timestamp, now), floor });
        const prior = Number(before.spentUsd ?? 0);
        return { written, complete, spendRaised: floor > (Number.isFinite(prior) ? prior : 0) + 1e-9 };
      });
      return run();
    }

    async listScopedAgentRoomConversations(): Promise<Array<IAgentConversation & { rotatedFrom?: string | null; closedAt?: Date | null }>> {
      const rows = this.getTenantDb().prepare(`
        SELECT * FROM ${TABLES.agentConversations}
        WHERE scopeKind IS NOT NULL AND scopeKind <> 'adhoc'
        ORDER BY createdAt, id
      `).all() as SqliteRow[];
      return rows.map((row) => ({
        ...this.mapConversation(row),
        rotatedFrom: row.rotatedFrom ? String(row.rotatedFrom) : null,
        closedAt: row.closedAt ? this.toDate(row.closedAt) : null,
      }));
    }

    async moveAgentConversationBelongings(fromId: string, toId: string): Promise<number> {
      const db = this.getTenantDb();
      const run = db.transaction(() => {
        let changed = 0;
        for (const table of [TABLES.agentMessageFeedback, TABLES.files, TABLES.agentRuns, TABLES.agentPendingActions]) {
          changed += db.prepare(`UPDATE ${table} SET conversationId = @toId WHERE conversationId = @fromId`).run({ fromId, toId }).changes;
        }
        return changed;
      });
      return run();
    }

    async fenceAgentConversationForMerge(
      conversationId: string,
      targetId: string,
      options: { turnQuietSince: Date },
    ): Promise<'fenced' | 'busy' | 'missing'> {
      const db = this.getTenantDb();
      // One transaction (SQLite runs one writer at a time): a message-store write of the room is a transaction too, so
      // none is half done here, and no turn takes the room over between the read and the write.
      const run = db.transaction((): 'fenced' | 'busy' | 'missing' => {
        const room = db.prepare(`SELECT mergingInto, runtimeStatus, updatedAt FROM ${TABLES.agentConversations} WHERE id = @id`)
          .get({ id: conversationId }) as SqliteRow | undefined;
        if (!room) return 'missing';
        if (room.mergingInto) return room.mergingInto === targetId ? 'fenced' : 'busy';
        if (room.runtimeStatus === 'running') {
          const event = db.prepare(`SELECT createdAt FROM ${TABLES.agentSessionEvents} WHERE conversationId = @id ORDER BY seq DESC LIMIT 1`)
            .get({ id: conversationId }) as SqliteRow | undefined;
          const active = Math.max(this.toDate(room.updatedAt)?.getTime() ?? 0, event ? this.toDate(event.createdAt)?.getTime() ?? 0 : 0);
          if (active >= options.turnQuietSince.getTime()) return 'busy';
        }
        db.prepare(`UPDATE ${TABLES.agentConversations} SET mergingInto = @targetId WHERE id = @id`).run({ id: conversationId, targetId });
        return 'fenced';
      });
      return run();
    }

    async unfenceAgentConversationForMerge(conversationId: string, targetId: string): Promise<void> {
      this.getTenantDb()
        .prepare(`UPDATE ${TABLES.agentConversations} SET mergingInto = NULL WHERE id = @id AND mergingInto = @targetId`)
        .run({ id: conversationId, targetId });
    }

    async removeMergedAgentConversation(conversationId: string): Promise<boolean> {
      const db = this.getTenantDb();
      const run = db.transaction(() => {
        // The conversation first: from then on nothing finds it.
        const removed = db.prepare(`DELETE FROM ${TABLES.agentConversations} WHERE id = @id AND mergingInto IS NOT NULL`).run({ id: conversationId }).changes === 1;
        if (!removed) return false;
        db.prepare(`DELETE FROM ${TABLES.agentConversationStates} WHERE conversationId = @id`).run({ id: conversationId });
        db.prepare(`DELETE FROM ${TABLES.agentSessionEvents} WHERE conversationId = @id`).run({ id: conversationId });
        db.prepare(`DELETE FROM ${TABLES.agentConversationMessages} WHERE conversationId = @id`).run({ id: conversationId });
        return true;
      });
      return run();
    }

    async clearAgentRoomRotationFields(): Promise<{ conversations: number; agents: number; versions: number }> {
      const db = this.getTenantDb();
      const run = db.transaction(() => {
        let conversations = 0;
        const rows = db.prepare(`
          SELECT id, metadata FROM ${TABLES.agentConversations}
          WHERE rotatedFrom IS NOT NULL OR closedAt IS NOT NULL OR metadata LIKE @pattern
        `).all({ pattern: '%"roomCarry"%' }) as SqliteRow[];
        const update = db.prepare(`UPDATE ${TABLES.agentConversations} SET rotatedFrom = NULL, closedAt = NULL, metadata = @metadata WHERE id = @id`);
        for (const row of rows) {
          const metadata = this.parseJson<Record<string, unknown>>(row.metadata, {});
          delete metadata.roomCarry;
          conversations += update.run({ id: row.id, metadata: this.toJson(metadata) }).changes;
        }
        const withoutRotate = (table: string, column: 'config' | 'snapshot'): number => {
          let changed = 0;
          const found = db.prepare(`SELECT id, ${column} AS value FROM ${table} WHERE ${column} LIKE @pattern`).all({ pattern: '%"rotate"%' }) as SqliteRow[];
          const write = db.prepare(`UPDATE ${table} SET ${column} = @value WHERE id = @id`);
          for (const row of found) {
            const value = this.parseJson<Record<string, unknown>>(row.value, {});
            const config = (column === 'config' ? value : value.config) as { session?: Record<string, unknown> } | undefined;
            if (!config?.session || !('rotate' in config.session)) continue;
            delete config.session.rotate;
            changed += write.run({ id: row.id, value: this.toJson(value) }).changes;
          }
          return changed;
        };
        return { conversations, agents: withoutRotate(TABLES.agents, 'config'), versions: withoutRotate(TABLES.agentVersions, 'snapshot') };
      });
      return run();
    }

    async hasAgentRoomRotationFields(): Promise<boolean> {
      const db = this.getTenantDb();
      if (db.prepare(`SELECT 1 FROM ${TABLES.agentConversations} WHERE rotatedFrom IS NOT NULL OR closedAt IS NOT NULL LIMIT 1`).get()) {
        return true;
      }
      // The LIKE only finds candidates (a nested key, another setting's `rotate` match it too): they are parsed a page at
      // a time, and the first real field ends the search.
      const anyParsed = (table: string, column: string, pattern: string, holds: (value: Record<string, unknown>) => boolean): boolean => {
        const page = db.prepare(`SELECT id, ${column} AS value FROM ${table} WHERE ${column} LIKE @pattern AND id > @after ORDER BY id LIMIT @limit`);
        for (let after = ''; ;) {
          const rows = page.all({ pattern, after, limit: ROTATION_SCAN_PAGE }) as SqliteRow[];
          if (rows.some((row) => holds(this.parseJson<Record<string, unknown>>(row.value, {})))) return true;
          if (rows.length < ROTATION_SCAN_PAGE) return false;
          after = String(rows[rows.length - 1].id);
        }
      };
      const rotates = (config: unknown) => {
        const session = (config as { session?: Record<string, unknown> } | undefined)?.session;
        return Boolean(session && 'rotate' in session);
      };
      return anyParsed(TABLES.agentConversations, 'metadata', '%"roomCarry"%', (metadata) => 'roomCarry' in metadata)
        || anyParsed(TABLES.agents, 'config', '%"rotate"%', (config) => rotates(config))
        || anyParsed(TABLES.agentVersions, 'snapshot', '%"rotate"%', (snapshot) => rotates(snapshot.config));
    }

    /** The transcripts of `conversations` attached to them: whole, or (`meta`) each message as role and time only. */
    async withConversationMessages(
      conversations: IAgentConversation[],
      fields: 'meta' | 'full',
    ): Promise<IAgentConversationWithMessages[]> {
      const ids = conversations.map((conversation) => String(conversation._id));
      const byConversation = new Map<string, IAgentConversationStoredMessage[]>(ids.map((id) => [id, []]));
      if (ids.length > 0) {
        const params: Record<string, unknown> = {};
        const names = ids.map((id, i) => { params[`c${i}`] = id; return `@c${i}`; });
        const columns = fields === 'meta' ? 'conversationId, seq, messageId, role, timestamp' : '*';
        const rows = this.getTenantDb().prepare(`
          SELECT ${columns} FROM ${TABLES.agentConversationMessages}
          WHERE conversationId IN (${names.join(', ')})
          ORDER BY conversationId, seq
        `).all(params) as SqliteRow[];
        for (const row of rows) {
          const message = this.mapStoredMessage(row);
          byConversation.get(String(row.conversationId))?.push(fields === 'meta' ? { ...message, content: '' } : message);
        }
      }
      return conversations.map((conversation) => ({ ...conversation, messages: byConversation.get(String(conversation._id)) ?? [] }));
    }

    async findAgentConversationState(conversationId: string): Promise<IAgentConversationState | null> {
      const db = this.getTenantDb();
      const row = db.prepare(
        `SELECT * FROM ${TABLES.agentConversationStates} WHERE conversationId = @conversationId`,
      ).get({ conversationId }) as SqliteRow | undefined;
      if (!row) return null;
      return {
        _id: String(row.id),
        conversationId: String(row.conversationId),
        tenantId: String(row.tenantId),
        projectId: String(row.projectId ?? ''),
        agentKey: String(row.agentKey),
        snapshot: String(row.snapshot),
        ...(row.pausedSnapshot ? { pausedSnapshot: String(row.pausedSnapshot) } : {}),
        messageCount: Number(row.messageCount) || 0,
        sizeBytes: Number(row.sizeBytes) || 0,
        createdAt: row.createdAt ? new Date(row.createdAt as string) : undefined,
        updatedAt: row.updatedAt ? new Date(row.updatedAt as string) : undefined,
      };
    }

    async saveAgentConversationState(
      state: Omit<IAgentConversationState, '_id' | 'createdAt' | 'updatedAt'>,
    ): Promise<void> {
      const db = this.getTenantDb();
      const now = this.now();
      db.prepare(`
        INSERT INTO ${TABLES.agentConversationStates}
        (id, conversationId, tenantId, projectId, agentKey, snapshot, pausedSnapshot, messageCount, sizeBytes, createdAt, updatedAt)
        VALUES (@id, @conversationId, @tenantId, @projectId, @agentKey, @snapshot, @pausedSnapshot, @messageCount, @sizeBytes, @now, @now)
        ON CONFLICT(conversationId) DO UPDATE SET
          snapshot = excluded.snapshot,
          pausedSnapshot = excluded.pausedSnapshot,
          messageCount = excluded.messageCount,
          sizeBytes = excluded.sizeBytes,
          updatedAt = excluded.updatedAt
      `).run({
        id: this.newId(),
        conversationId: state.conversationId,
        tenantId: state.tenantId,
        projectId: state.projectId,
        agentKey: state.agentKey,
        snapshot: state.snapshot,
        // Null clears a paused state left by an earlier pause.
        pausedSnapshot: state.pausedSnapshot ?? null,
        messageCount: state.messageCount,
        sizeBytes: state.sizeBytes,
        now,
      });
    }

    async deleteAgentConversationState(conversationId: string): Promise<boolean> {
      const db = this.getTenantDb();
      return db.prepare(
        `DELETE FROM ${TABLES.agentConversationStates} WHERE conversationId = @conversationId`,
      ).run({ conversationId }).changes === 1;
    }

    async findAgentConversationById(id: string): Promise<IAgentConversation | null> {
      const db = this.getTenantDb();
      // A room the merge has fenced is not found (`fenceAgentConversationForMerge`).
      const row = db.prepare(`SELECT * FROM ${TABLES.agentConversations} WHERE id = @id AND mergingInto IS NULL`).get({ id }) as SqliteRow | undefined;
      return row ? this.mapConversation(row) : null;
    }

    async findAgentConversationsByTranscriptHash(filter: {
      projectId: string;
      agentKey: string;
      createdBy: string;
      transcriptHash: string;
    }, limit: number): Promise<IAgentConversation[]> {
      const rows = this.getTenantDb().prepare(
        `SELECT * FROM ${TABLES.agentConversations}
         WHERE projectId = @projectId AND agentKey = @agentKey AND createdBy = @createdBy AND transcriptHash = @transcriptHash
         ORDER BY updatedAt DESC LIMIT @limit`,
      ).all({ ...filter, limit: Math.max(1, Math.floor(limit)) }) as SqliteRow[];
      return rows.map((row) => this.mapConversation(row));
    }

    async listAgentConversations(
      agentKey: string,
      filters?: { projectId?: string; limit?: number; skip?: number; createdBy?: string },
    ): Promise<IAgentConversation[]> {
      const db = this.getTenantDb();
      const conditions: string[] = ['agentKey = @agentKey'];
      const params: Record<string, unknown> = { agentKey };

      if (filters?.projectId !== undefined) { conditions.push('projectId = @projectId'); params.projectId = filters.projectId; }
      if (filters?.createdBy !== undefined) { conditions.push('createdBy = @createdBy'); params.createdBy = filters.createdBy; }

      const sql = `SELECT * FROM ${TABLES.agentConversations} WHERE ${conditions.join(' AND ')} ORDER BY updatedAt DESC`
        + sqlLimitOffset(sqlLimit(filters?.limit, 0), clampSkip(filters?.skip));

      const rows = db.prepare(sql).all(params) as SqliteRow[];
      return rows.map((r) => this.mapConversation(r));
    }

    async listAgentConversationPage(filters: {
      projectId: string;
      agentKey?: string;
      runtimeStatus?: AgentSessionRuntimeStatus;
      limit: number;
      after?: { createdAt: Date; id: string };
      excludeAgentKeys?: string[];
      ownOnly?: { userId: string; viewableAgentKeys?: string[] };
    }): Promise<IAgentConversationListItem[]> {
      const db = this.getTenantDb();
      const conditions: string[] = ['projectId = @projectId'];
      const params: Record<string, unknown> = { projectId: filters.projectId, limit: filters.limit };
      if (filters.agentKey) { conditions.push('agentKey = @agentKey'); params.agentKey = filters.agentKey; }
      if (filters.excludeAgentKeys?.length) {
        const names = filters.excludeAgentKeys.map((key, i) => { params[`xKey${i}`] = key; return `@xKey${i}`; });
        conditions.push(`agentKey NOT IN (${names.join(', ')})`);
      }
      if (filters.ownOnly) {
        // The caller's own sessions, and every session of the agents they may view; nothing else - an agent that
        // is not named (including one that no longer exists) shows only what the caller started.
        params.ownOnlyUser = filters.ownOnly.userId;
        const keys = filters.ownOnly.viewableAgentKeys ?? [];
        if (keys.length === 0) {
          conditions.push('createdBy = @ownOnlyUser');
        } else {
          const names = keys.map((key, i) => { params[`ownOnlyKey${i}`] = key; return `@ownOnlyKey${i}`; });
          conditions.push(`(createdBy = @ownOnlyUser OR agentKey IN (${names.join(', ')}))`);
        }
      }
      if (filters.runtimeStatus === 'idle') {
        conditions.push("(runtimeStatus IS NULL OR runtimeStatus = 'idle')");
      } else if (filters.runtimeStatus) {
        conditions.push('runtimeStatus = @runtimeStatus');
        params.runtimeStatus = filters.runtimeStatus;
      }
      if (filters.after) {
        // Keyset on (createdAt, id), newest first: the rows strictly after the last one of the previous page.
        conditions.push('(createdAt < @afterCreatedAt OR (createdAt = @afterCreatedAt AND id < @afterId))');
        params.afterCreatedAt = filters.after.createdAt.toISOString();
        params.afterId = filters.after.id;
      }
      const rows = db.prepare(`
        SELECT id, tenantId, projectId, agentKey, title, metadata, createdBy, createdAt, updatedAt,
               runtimeStatus, stopReason, pendingActionIds, lastEventSeq, budget, spentUsd, kbRestricted,
               messageCount, lastMessageAt
        FROM ${TABLES.agentConversations}
        WHERE ${conditions.join(' AND ')}
        ORDER BY createdAt DESC, id DESC
        LIMIT @limit
      `).all(params) as SqliteRow[];
      return rows.map((row) => ({ ...this.mapConversation(row), messageCount: Number(row.messageCount ?? 0) }));
    }

    async listProjectAgentConversations(filters: {
      projectId: string;
      runtimeStatuses?: AgentSessionRuntimeStatus[];
      ids?: string[];
      excludeAgentKeys?: string[];
      ownOnly?: { userId: string; viewableAgentKeys?: string[] };
      before?: { updatedAt: Date; id: string };
      limit: number;
    }): Promise<IAgentConversationActivityRow[]> {
      // Narrowing lists that cannot match anything need no query.
      if (filters.runtimeStatuses?.length === 0 || filters.ids?.length === 0) return [];
      const conditions: string[] = ['projectId = @projectId'];
      const params: Record<string, unknown> = { projectId: filters.projectId, limit: filters.limit };
      if (filters.excludeAgentKeys?.length) {
        const names = filters.excludeAgentKeys.map((key, i) => { params[`xKey${i}`] = key; return `@xKey${i}`; });
        conditions.push(`agentKey NOT IN (${names.join(', ')})`);
      }
      if (filters.ids) {
        const names = filters.ids.map((id, i) => { params[`id${i}`] = id; return `@id${i}`; });
        conditions.push(`id IN (${names.join(', ')})`);
      }
      if (filters.runtimeStatuses) {
        const names = filters.runtimeStatuses.map((status, i) => { params[`status${i}`] = status; return `@status${i}`; });
        // A conversation that never ran has no status: "idle" covers it.
        conditions.push(`(runtimeStatus IN (${names.join(', ')})${filters.runtimeStatuses.includes('idle') ? ' OR runtimeStatus IS NULL' : ''})`);
      }
      if (filters.ownOnly) {
        // The caller's own sessions, and every session of the agents they may view; nothing else.
        params.ownOnlyUser = filters.ownOnly.userId;
        const keys = filters.ownOnly.viewableAgentKeys ?? [];
        if (keys.length === 0) {
          conditions.push('createdBy = @ownOnlyUser');
        } else {
          const names = keys.map((key, i) => { params[`ownOnlyKey${i}`] = key; return `@ownOnlyKey${i}`; });
          conditions.push(`(createdBy = @ownOnlyUser OR agentKey IN (${names.join(', ')}))`);
        }
      }
      if (filters.before) {
        // Keyset on (updatedAt, id), newest first: the rows strictly after the last one of the previous page.
        conditions.push('(updatedAt < @beforeUpdatedAt OR (updatedAt = @beforeUpdatedAt AND id < @beforeId))');
        params.beforeUpdatedAt = filters.before.updatedAt.toISOString();
        params.beforeId = filters.before.id;
      }
      const rows = this.getTenantDb().prepare(
        `SELECT * FROM ${TABLES.agentConversations}
         WHERE ${conditions.join(' AND ')}
         ORDER BY updatedAt DESC, id DESC
         LIMIT @limit`,
      ).all(params) as SqliteRow[];
      // The page first; then what a summary counts of its messages, never their bodies.
      const tallies = await this.listAgentConversationMessageTallies(rows.map((row) => String(row.id)));
      return rows.map((row) => ({ ...this.mapConversation(row), messages: tallies[String(row.id)] ?? [] }));
    }

    async listAgentConversationsForAnalysis(filters: {
      projectId: string;
      agentKeys?: string[];
      ids?: string[];
      updatedFrom?: Date;
      updatedTo?: Date;
      ownOnly?: { userId: string; viewableAgentKeys?: string[] };
      before?: { updatedAt: Date; id: string };
      limit: number;
      fields: 'meta' | 'full';
    }): Promise<IAgentConversationWithMessages[]> {
      // An empty narrowing list matches nothing.
      if (filters.agentKeys?.length === 0 || filters.ids?.length === 0) return [];
      const conditions: string[] = ['projectId = @projectId'];
      const params: Record<string, unknown> = {
        projectId: filters.projectId,
        limit: Math.min(500, Math.max(1, Math.floor(filters.limit))),
      };
      if (filters.agentKeys) {
        const names = filters.agentKeys.map((key, i) => { params[`agentKey${i}`] = key; return `@agentKey${i}`; });
        conditions.push(`agentKey IN (${names.join(', ')})`);
      }
      if (filters.ids) {
        const names = filters.ids.slice(0, 500).map((id, i) => { params[`id${i}`] = id; return `@id${i}`; });
        conditions.push(`id IN (${names.join(', ')})`);
      }
      if (filters.updatedFrom) { conditions.push('updatedAt >= @updatedFrom'); params.updatedFrom = filters.updatedFrom.toISOString(); }
      if (filters.updatedTo) { conditions.push('updatedAt < @updatedTo'); params.updatedTo = filters.updatedTo.toISOString(); }
      if (filters.ownOnly) {
        // Same visibility as listProjectAgentConversations.
        params.ownOnlyUser = filters.ownOnly.userId;
        const keys = filters.ownOnly.viewableAgentKeys ?? [];
        if (keys.length === 0) {
          conditions.push('createdBy = @ownOnlyUser');
        } else {
          const names = keys.map((key, i) => { params[`ownOnlyKey${i}`] = key; return `@ownOnlyKey${i}`; });
          conditions.push(`(createdBy = @ownOnlyUser OR agentKey IN (${names.join(', ')}))`);
        }
      }
      if (filters.before) {
        conditions.push('(updatedAt < @beforeUpdatedAt OR (updatedAt = @beforeUpdatedAt AND id < @beforeId))');
        params.beforeUpdatedAt = filters.before.updatedAt.toISOString();
        params.beforeId = filters.before.id;
      }
      const rows = this.getTenantDb().prepare(
        `SELECT * FROM ${TABLES.agentConversations}
         WHERE ${conditions.join(' AND ')}
         ORDER BY updatedAt DESC, id DESC
         LIMIT @limit`,
      ).all(params) as SqliteRow[];
      // The page first, then its transcripts ('meta': each message's role and time only).
      return this.withConversationMessages(rows.map((row) => this.mapConversation(row)), filters.fields);
    }

    async searchAgentConversations(filters: {
      projectId: string;
      search: string;
      agentKeys?: string[];
      createdBy?: string;
      limit?: number;
      skip?: number;
    }): Promise<IAgentConversationSearchHit[]> {
      const needle = normalizeConversationSearch(filters.search);
      if (!needle || filters.agentKeys?.length === 0) return [];
      const db = this.getTenantDb();
      const conditions: string[] = ['projectId = @projectId'];
      const params: Record<string, unknown> = {
        projectId: filters.projectId,
        pattern: toLikePattern(needle),
        limit: Math.max(1, Math.floor(filters.limit ?? 20)),
        offset: Math.max(0, Math.floor(filters.skip ?? 0)),
      };
      if (filters.agentKeys) {
        const names = filters.agentKeys.map((key, i) => { params[`agentKey${i}`] = key; return `@agentKey${i}`; });
        conditions.push(`agentKey IN (${names.join(', ')})`);
      }
      if (filters.createdBy !== undefined) { conditions.push('createdBy = @createdBy'); params.createdBy = filters.createdBy; }
      // The needle is only ever a bound LIKE pattern (its % _ \ escaped), matched against the title and the text of
      // the conversation's user and assistant messages.
      const inText = `role IN ('user', 'assistant') AND content LIKE @pattern ESCAPE '\\'`;
      conditions.push(`(title LIKE @pattern ESCAPE '\\' OR EXISTS (
        SELECT 1 FROM ${TABLES.agentConversationMessages} m
        WHERE m.conversationId = ${TABLES.agentConversations}.id AND ${inText}))`);
      const rows = db.prepare(`
        SELECT * FROM ${TABLES.agentConversations}
        WHERE ${conditions.join(' AND ')}
        ORDER BY updatedAt DESC, id DESC
        LIMIT @limit OFFSET @offset
      `).all(params) as SqliteRow[];
      const firstMatch = db.prepare(`
        SELECT * FROM ${TABLES.agentConversationMessages}
        WHERE conversationId = @conversationId AND ${inText}
        ORDER BY seq LIMIT 1
      `);
      const hits: IAgentConversationSearchHit[] = [];
      for (const row of rows) {
        const conversation = this.mapConversation(row);
        const titleMatch = findConversationSearchMatch(conversation.title, [], needle);
        const first = titleMatch ? undefined : firstMatch.get({ conversationId: String(row.id), pattern: params.pattern }) as SqliteRow | undefined;
        const searchMatch = titleMatch ?? findConversationSearchMatch(undefined, first ? [this.mapStoredMessage(first)] : [], needle);
        hits.push({ ...conversation, messageCount: conversation.messageCount ?? 0, ...(searchMatch ? { searchMatch } : {}) });
      }
      return hits;
    }

    async searchAgentConversationMessages(filter: {
      projectId: string;
      conversationIds: string[];
      patterns: string[];
      after?: Date;
      before?: Date;
      limit: number;
    }): Promise<IAgentConversationMessageHit[]> {
      const bounded = boundMessageSearch(filter);
      if (!bounded) return [];
      const params: Record<string, unknown> = { projectId: filter.projectId, limit: bounded.limit };
      const ids = bounded.conversationIds.map((id, i) => { params[`c${i}`] = id; return `@c${i}`; });
      // Each pattern is only ever a bound LIKE pattern (its % _ \ escaped).
      const texts = bounded.patterns.map((pattern, i) => { params[`p${i}`] = toLikePattern(pattern); return `content LIKE @p${i} ESCAPE '\\'`; });
      const conditions = [
        'projectId = @projectId',
        `conversationId IN (${ids.join(', ')})`,
        `role IN ('user', 'assistant')`,
        `(${texts.join(' OR ')})`,
      ];
      if (filter.after) { conditions.push('timestamp >= @after'); params.after = filter.after.toISOString(); }
      if (filter.before) { conditions.push('timestamp < @before'); params.before = filter.before.toISOString(); }
      const rows = this.getTenantDb().prepare(`
        SELECT conversationId, messageId, seq, role, content, timestamp FROM ${TABLES.agentConversationMessages}
        WHERE ${conditions.join(' AND ')}
        ORDER BY timestamp DESC, seq DESC
        LIMIT @limit
      `).all(params) as SqliteRow[];
      return rows.map((row) => ({
        conversationId: String(row.conversationId),
        id: String(row.messageId),
        seq: Number(row.seq),
        role: String(row.role),
        content: row.content === null || row.content === undefined ? '' : String(row.content),
        timestamp: new Date(String(row.timestamp)),
      }));
    }

    // ── Agent session event log ──────────────────────────────────

    async appendAgentSessionEvents(events: NewAgentSessionEvent[]): Promise<void> {
      if (events.length === 0) return;
      const db = this.getTenantDb();
      const insert = db.prepare(`
        INSERT INTO ${TABLES.agentSessionEvents}
        (id, tenantId, projectId, agentKey, conversationId, seq, type, data, runId, createdAt, expiresAt)
        VALUES (@id, @tenantId, @projectId, @agentKey, @conversationId, @seq, @type, @data, @runId, @createdAt, @expiresAt)
      `);
      // One transaction: a conflicting seq keeps nothing of the batch.
      const run = db.transaction(() => {
        for (const event of events) {
          insert.run({
            id: event._id ?? `sevt_${this.newId().replace(/-/g, '').slice(0, 24)}`,
            tenantId: event.tenantId,
            projectId: event.projectId,
            agentKey: event.agentKey,
            conversationId: event.conversationId,
            seq: event.seq,
            type: event.type,
            data: this.toJson(event.data ?? {}),
            runId: event.runId ?? null,
            createdAt: new Date(event.createdAt).toISOString(),
            expiresAt: new Date(event.expiresAt).toISOString(),
          });
        }
      });
      try {
        run();
      } catch (error) {
        if ((error as { code?: string } | null)?.code === 'SQLITE_CONSTRAINT_UNIQUE'
          || (error as { code?: string } | null)?.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
          throw new AgentSessionEventSeqConflictError(events[0].conversationId);
        }
        throw error;
      }
    }

    async listAgentSessionEvents(
      conversationId: string,
      options?: { afterSeq?: number; types?: string[]; limit?: number; runId?: string },
    ): Promise<IAgentSessionEvent[]> {
      const db = this.getTenantDb();
      const conditions = ['conversationId = @conversationId'];
      const params: Record<string, unknown> = { conversationId };
      if (options?.runId) {
        conditions.push('runId = @runId');
        params.runId = options.runId;
      }
      if (options?.afterSeq !== undefined && options.afterSeq > 0) {
        conditions.push('seq > @afterSeq');
        params.afterSeq = options.afterSeq;
      }
      if (options?.types && options.types.length > 0) {
        const names = options.types.map((_, i) => `@type${i}`);
        options.types.forEach((t, i) => { params[`type${i}`] = t; });
        conditions.push(`type IN (${names.join(', ')})`);
      }
      let sql = `SELECT * FROM ${TABLES.agentSessionEvents} WHERE ${conditions.join(' AND ')} ORDER BY seq ASC`;
      if (options?.limit) sql += ` LIMIT ${clampLimit(options.limit, 1, Number.MAX_SAFE_INTEGER)}`;
      const rows = db.prepare(sql).all(params) as SqliteRow[];
      return rows.map((row) => ({
        _id: String(row.id),
        tenantId: String(row.tenantId),
        projectId: String(row.projectId ?? ''),
        agentKey: String(row.agentKey),
        conversationId: String(row.conversationId),
        seq: Number(row.seq),
        type: String(row.type),
        data: this.parseJson<Record<string, unknown>>(row.data, {}),
        ...(row.runId ? { runId: String(row.runId) } : {}),
        createdAt: new Date(row.createdAt as string),
        expiresAt: new Date(row.expiresAt as string),
      }));
    }

    async getAgentSessionMaxSeq(conversationId: string): Promise<number> {
      const db = this.getTenantDb();
      const row = db.prepare(
        `SELECT MAX(seq) AS maxSeq FROM ${TABLES.agentSessionEvents} WHERE conversationId = @conversationId`,
      ).get({ conversationId }) as { maxSeq: number | null } | undefined;
      return Number(row?.maxSeq ?? 0) || 0;
    }

    async deleteAgentSessionEvents(conversationId: string): Promise<number> {
      const db = this.getTenantDb();
      return db.prepare(`DELETE FROM ${TABLES.agentSessionEvents} WHERE conversationId = @conversationId`).run({ conversationId }).changes;
    }

    async cleanupAgentSessionEventRetention(options: { olderThan: Date; batchSize?: number }): Promise<{ deletedCount: number }> {
      const db = this.getTenantDb();
      const params: Record<string, unknown> = { olderThan: options.olderThan.toISOString() };
      const batched = Boolean(options.batchSize && options.batchSize > 0);
      const sql = batched
        ? `DELETE FROM ${TABLES.agentSessionEvents} WHERE id IN (SELECT id FROM ${TABLES.agentSessionEvents} WHERE expiresAt < @olderThan LIMIT @batchSize)`
        : `DELETE FROM ${TABLES.agentSessionEvents} WHERE expiresAt < @olderThan`;
      return { deletedCount: db.prepare(sql).run(batched ? { ...params, batchSize: options.batchSize } : params).changes };
    }

    // ── Agent pending actions ────────────────────────────────────

    async createAgentPendingActions(
      actions: Array<Omit<IAgentPendingAction, '_id'>>,
    ): Promise<IAgentPendingAction[]> {
      if (actions.length === 0) return [];
      const db = this.getTenantDb();
      const insert = db.prepare(`
        INSERT INTO ${TABLES.agentPendingActions}
        (id, tenantId, projectId, agentKey, conversationId, runId, kind, sdkId, toolCallId, toolName, args, questions,
         allowFreeText, status, requestedAt, expiresAt, resolvedAt, resolvedBy, resolution, agentVersion, usePublished, createdBy,
         clientTool, subagent, delegationToolCallId, reason)
        VALUES (@id, @tenantId, @projectId, @agentKey, @conversationId, @runId, @kind, @sdkId, @toolCallId, @toolName, @args,
         @questions, @allowFreeText, @status, @requestedAt, @expiresAt, @resolvedAt, @resolvedBy, @resolution, @agentVersion,
         @usePublished, @createdBy, @clientTool, @subagent, @delegationToolCallId, @reason)
      `);
      const created: IAgentPendingAction[] = actions.map((action) => ({
        ...action,
        _id: `act_${this.newId().replace(/-/g, '').slice(0, 24)}`,
      }));
      db.transaction(() => {
        for (const action of created) {
          insert.run({
            id: action._id,
            tenantId: action.tenantId,
            projectId: action.projectId,
            agentKey: action.agentKey,
            conversationId: action.conversationId,
            runId: action.runId ?? null,
            kind: action.kind,
            sdkId: action.sdkId,
            toolCallId: action.toolCallId ?? null,
            toolName: action.toolName ?? null,
            args: action.args === undefined ? null : this.toJson(action.args),
            questions: action.questions ? this.toJson(action.questions) : null,
            allowFreeText: action.allowFreeText === undefined ? null : action.allowFreeText ? 1 : 0,
            status: action.status,
            requestedAt: new Date(action.requestedAt).toISOString(),
            expiresAt: action.expiresAt ? new Date(action.expiresAt).toISOString() : null,
            resolvedAt: action.resolvedAt ? new Date(action.resolvedAt).toISOString() : null,
            resolvedBy: action.resolvedBy ?? null,
            resolution: action.resolution ? this.toJson(action.resolution) : null,
            agentVersion: action.agentVersion ?? null,
            usePublished: action.usePublished === undefined ? null : action.usePublished ? 1 : 0,
            createdBy: action.createdBy ?? null,
            clientTool: action.clientTool ? this.toJson(action.clientTool) : null,
            subagent: action.subagent ?? null,
            delegationToolCallId: action.delegationToolCallId ?? null,
            reason: action.reason ? this.toJson(action.reason) : null,
          });
        }
      })();
      return created;
    }

    async findAgentPendingActionById(id: string): Promise<IAgentPendingAction | null> {
      const db = this.getTenantDb();
      const row = db.prepare(`SELECT * FROM ${TABLES.agentPendingActions} WHERE id = @id`).get({ id }) as SqliteRow | undefined;
      return row ? this.mapPendingAction(row) : null;
    }

    async listAgentPendingActions(
      conversationId: string,
      options?: { status?: IAgentPendingAction['status'] },
    ): Promise<IAgentPendingAction[]> {
      const db = this.getTenantDb();
      const params: Record<string, unknown> = { conversationId };
      let sql = `SELECT * FROM ${TABLES.agentPendingActions} WHERE conversationId = @conversationId`;
      if (options?.status) { sql += ' AND status = @status'; params.status = options.status; }
      sql += ' ORDER BY requestedAt ASC, rowid ASC';
      return (db.prepare(sql).all(params) as SqliteRow[]).map((row) => this.mapPendingAction(row));
    }

    async updateAgentPendingAction(
      id: string,
      data: Partial<Omit<IAgentPendingAction, '_id' | 'tenantId' | 'projectId' | 'conversationId'>>,
      options?: { onlyIfStatus?: IAgentPendingAction['status'] },
    ): Promise<IAgentPendingAction | null> {
      const db = this.getTenantDb();
      const sets: string[] = [];
      const params: Record<string, unknown> = { id, onlyIfStatus: options?.onlyIfStatus ?? 'pending' };
      const scalar = ['status', 'resolvedBy', 'toolName', 'toolCallId', 'sdkId', 'runId', 'createdBy'] as const;
      for (const field of scalar) {
        if (data[field] !== undefined) { sets.push(`${field} = @${field}`); params[field] = data[field]; }
      }
      for (const field of ['requestedAt', 'expiresAt', 'resolvedAt'] as const) {
        if (data[field] !== undefined) {
          sets.push(`${field} = @${field}`);
          params[field] = data[field] ? new Date(data[field] as Date).toISOString() : null;
        }
      }
      for (const field of ['args', 'questions', 'resolution'] as const) {
        if (data[field] !== undefined) { sets.push(`${field} = @${field}`); params[field] = data[field] === null ? null : this.toJson(data[field]); }
      }
      if (data.agentVersion !== undefined) { sets.push('agentVersion = @agentVersion'); params.agentVersion = data.agentVersion; }
      for (const field of ['allowFreeText', 'usePublished'] as const) {
        if (data[field] !== undefined) { sets.push(`${field} = @${field}`); params[field] = data[field] ? 1 : 0; }
      }
      if (sets.length === 0) return this.findAgentPendingActionById(id);
      const result = db.prepare(
        `UPDATE ${TABLES.agentPendingActions} SET ${sets.join(', ')} WHERE id = @id AND status = @onlyIfStatus`,
      ).run(params);
      if (result.changes === 0) return null;
      return this.findAgentPendingActionById(id);
    }

    async listExpiredAgentPendingActions(now: Date, limit = 100): Promise<IAgentPendingAction[]> {
      const db = this.getTenantDb();
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.agentPendingActions}
         WHERE status = 'pending' AND expiresAt IS NOT NULL AND expiresAt < @now
         ORDER BY expiresAt ASC LIMIT @limit`,
      ).all({ now: now.toISOString(), limit }) as SqliteRow[];
      return rows.map((row) => this.mapPendingAction(row));
    }

    async listPendingAgentActions(limit = 100): Promise<IAgentPendingAction[]> {
      const db = this.getTenantDb();
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.agentPendingActions} WHERE status = 'pending' ORDER BY requestedAt ASC LIMIT @limit`,
      ).all({ limit }) as SqliteRow[];
      return rows.map((row) => this.mapPendingAction(row));
    }

    async deleteAgentPendingActions(conversationId: string): Promise<number> {
      const db = this.getTenantDb();
      return db.prepare(`DELETE FROM ${TABLES.agentPendingActions} WHERE conversationId = @conversationId`).run({ conversationId }).changes;
    }

    // ── Message feedback ─────────────────────────────────────────

    async upsertAgentMessageFeedback(
      feedback: Omit<IAgentMessageFeedback, '_id' | 'createdAt' | 'updatedAt' | 'removedAt'>,
    ): Promise<{ feedback: IAgentMessageFeedback; created: boolean }> {
      const db = this.getTenantDb();
      const now = this.now();
      const params = {
        id: `fb_${this.newId().replace(/-/g, '').slice(0, 24)}`,
        tenantId: feedback.tenantId,
        projectId: feedback.projectId,
        agentKey: feedback.agentKey,
        agentVersion: feedback.agentVersion ?? null,
        conversationId: feedback.conversationId,
        messageId: feedback.messageId,
        messageIndex: feedback.messageIndex,
        userId: feedback.userId,
        channel: feedback.channel,
        portalId: feedback.portalId ?? null,
        rating: feedback.rating,
        reasons: this.toJson(feedback.reasons ?? []),
        comment: feedback.comment ?? null,
        now,
      };
      const existed = db.prepare(
        `SELECT 1 FROM ${TABLES.agentMessageFeedback} WHERE conversationId = @conversationId AND messageId = @messageId AND userId = @userId`,
      ).get(params) !== undefined;
      // A replacement keeps its id and createdAt and is live again (a cleared `removedAt`).
      db.prepare(`
        INSERT INTO ${TABLES.agentMessageFeedback}
        (id, tenantId, projectId, agentKey, agentVersion, conversationId, messageId, messageIndex, userId, channel,
         portalId, rating, reasons, comment, removedAt, createdAt, updatedAt)
        VALUES (@id, @tenantId, @projectId, @agentKey, @agentVersion, @conversationId, @messageId, @messageIndex, @userId,
         @channel, @portalId, @rating, @reasons, @comment, NULL, @now, @now)
        ON CONFLICT(conversationId, messageId, userId) DO UPDATE SET
          agentVersion = excluded.agentVersion,
          messageIndex = excluded.messageIndex,
          channel = excluded.channel,
          portalId = excluded.portalId,
          rating = excluded.rating,
          reasons = excluded.reasons,
          comment = excluded.comment,
          removedAt = NULL,
          updatedAt = excluded.updatedAt
      `).run(params);
      const stored = (await this.findAgentMessageFeedback(feedback.conversationId, feedback.messageId, feedback.userId))!;
      return { feedback: stored, created: !existed };
    }

    async findAgentMessageFeedback(conversationId: string, messageId: string, userId: string): Promise<IAgentMessageFeedback | null> {
      const row = this.getTenantDb().prepare(
        `SELECT * FROM ${TABLES.agentMessageFeedback} WHERE conversationId = @conversationId AND messageId = @messageId AND userId = @userId`,
      ).get({ conversationId, messageId, userId }) as SqliteRow | undefined;
      return row ? this.mapMessageFeedback(row) : null;
    }

    async deleteAgentMessageFeedback(conversationId: string, messageId: string, userId: string): Promise<boolean> {
      return this.getTenantDb().prepare(
        `DELETE FROM ${TABLES.agentMessageFeedback} WHERE conversationId = @conversationId AND messageId = @messageId AND userId = @userId`,
      ).run({ conversationId, messageId, userId }).changes > 0;
    }

    async listAgentMessageFeedbackByConversation(conversationId: string, options?: { userId?: string }): Promise<IAgentMessageFeedback[]> {
      const params: Record<string, unknown> = { conversationId };
      let sql = `SELECT * FROM ${TABLES.agentMessageFeedback} WHERE conversationId = @conversationId`;
      if (options?.userId) { sql += ' AND userId = @userId'; params.userId = options.userId; }
      sql += ' ORDER BY messageIndex ASC, createdAt ASC, rowid ASC';
      return (this.getTenantDb().prepare(sql).all(params) as SqliteRow[]).map((row) => this.mapMessageFeedback(row));
    }

    async listAgentMessageFeedback(
      filter: AgentMessageFeedbackFilter,
      options?: { limit?: number; skip?: number },
    ): Promise<{ items: IAgentMessageFeedback[]; total: number }> {
      const db = this.getTenantDb();
      const { where, params } = this.feedbackWhere(filter);
      const total = Number((db.prepare(`SELECT COUNT(*) AS cnt FROM ${TABLES.agentMessageFeedback} ${where}`).get(params) as SqliteRow).cnt) || 0;
      const limit = Math.max(1, Math.min(options?.limit ?? 50, 200));
      const skip = Math.max(0, options?.skip ?? 0);
      const rows = db.prepare(
        `SELECT * FROM ${TABLES.agentMessageFeedback} ${where} ORDER BY createdAt DESC, rowid DESC LIMIT @limit OFFSET @skip`,
      ).all({ ...params, limit, skip }) as SqliteRow[];
      return { items: rows.map((row) => this.mapMessageFeedback(row)), total };
    }

    async aggregateAgentMessageFeedback(filter: AgentMessageFeedbackFilter): Promise<AgentMessageFeedbackTotals> {
      const db = this.getTenantDb();
      const { where, params } = this.feedbackWhere(filter);
      const counts = db.prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN rating = 'up' THEN 1 ELSE 0 END), 0) AS up,
           COALESCE(SUM(CASE WHEN rating = 'down' THEN 1 ELSE 0 END), 0) AS down,
           COALESCE(SUM(CASE WHEN comment IS NOT NULL AND comment <> '' THEN 1 ELSE 0 END), 0) AS withComment
         FROM ${TABLES.agentMessageFeedback} ${where}`,
      ).get(params) as SqliteRow;
      const reasonRows = db.prepare(
        `SELECT j.value AS reason, COUNT(*) AS cnt
         FROM (SELECT reasons FROM ${TABLES.agentMessageFeedback} ${where}) AS f, json_each(f.reasons) AS j
         GROUP BY j.value`,
      ).all(params) as SqliteRow[];
      const reasons: Partial<Record<AgentFeedbackReason, number>> = {};
      for (const row of reasonRows) reasons[String(row.reason) as AgentFeedbackReason] = Number(row.cnt) || 0;
      return { up: Number(counts.up) || 0, down: Number(counts.down) || 0, withComment: Number(counts.withComment) || 0, reasons };
    }

    async markAgentMessageFeedbackRemoved(conversationId: string, fromIndex: number, at: Date = new Date()): Promise<number> {
      return this.getTenantDb().prepare(
        `UPDATE ${TABLES.agentMessageFeedback} SET removedAt = @at
         WHERE conversationId = @conversationId AND messageIndex >= @fromIndex AND removedAt IS NULL`,
      ).run({ conversationId, fromIndex, at: at.toISOString() }).changes;
    }

    async deleteAgentMessageFeedbackByConversation(conversationId: string): Promise<number> {
      return this.getTenantDb().prepare(
        `DELETE FROM ${TABLES.agentMessageFeedback} WHERE conversationId = @conversationId`,
      ).run({ conversationId }).changes;
    }

    // ── Private helpers ──────────────────────────────────────────

    private feedbackWhere(filter: AgentMessageFeedbackFilter): { where: string; params: Record<string, unknown> } {
      const clauses = ['projectId = @projectId', 'agentKey = @agentKey'];
      const params: Record<string, unknown> = { projectId: filter.projectId, agentKey: filter.agentKey };
      if (filter.rating) { clauses.push('rating = @rating'); params.rating = filter.rating; }
      if (filter.portalId) { clauses.push('portalId = @portalId'); params.portalId = filter.portalId; }
      if (filter.reason) {
        clauses.push('EXISTS (SELECT 1 FROM json_each(reasons) WHERE value = @reason)');
        params.reason = filter.reason;
      }
      if (filter.hasComment) clauses.push("comment IS NOT NULL AND comment <> ''");
      if (filter.from) { clauses.push('createdAt >= @from'); params.from = filter.from.toISOString(); }
      if (filter.to) { clauses.push('createdAt <= @to'); params.to = filter.to.toISOString(); }
      return { where: `WHERE ${clauses.join(' AND ')}`, params };
    }

    private mapMessageFeedback(row: SqliteRow): IAgentMessageFeedback {
      return {
        _id: String(row.id),
        tenantId: String(row.tenantId),
        projectId: String(row.projectId ?? ''),
        agentKey: String(row.agentKey),
        agentVersion: row.agentVersion === null || row.agentVersion === undefined ? null : Number(row.agentVersion),
        conversationId: String(row.conversationId),
        messageId: String(row.messageId),
        messageIndex: Number(row.messageIndex) || 0,
        userId: String(row.userId),
        channel: String(row.channel),
        ...(row.portalId ? { portalId: String(row.portalId) } : {}),
        rating: String(row.rating) as IAgentMessageFeedback['rating'],
        reasons: this.parseJson<AgentFeedbackReason[]>(row.reasons, []),
        ...(row.comment ? { comment: String(row.comment) } : {}),
        removedAt: row.removedAt ? new Date(row.removedAt as string) : null,
        createdAt: new Date(row.createdAt as string),
        updatedAt: new Date(row.updatedAt as string),
      };
    }

    private mapAgent(row: SqliteRow): IAgent {
      return {
        _id: String(row.id),
        tenantId: String(row.tenantId),
        projectId: String(row.projectId),
        key: String(row.key),
        name: String(row.name),
        description: row.description ? String(row.description) : undefined,
        config: this.parseJson(row.config, { modelKey: '' }),
        status: String(row.status) as IAgent['status'],
        publishedVersion:
          row.publishedVersion === null || row.publishedVersion === undefined
            ? null
            : Number(row.publishedVersion),
        latestVersion:
          row.latestVersion === null || row.latestVersion === undefined
            ? undefined
            : Number(row.latestVersion),
        metadata: row.metadata ? this.parseJson(row.metadata, {}) : undefined,
        ...(row.owner ? { owner: this.parseJson(row.owner, undefined as unknown as IAgent['owner']) } : {}),
        createdBy: String(row.createdBy),
        updatedBy: row.updatedBy ? String(row.updatedBy) : undefined,
        createdAt: row.createdAt ? new Date(row.createdAt as string) : undefined,
        updatedAt: row.updatedAt ? new Date(row.updatedAt as string) : undefined,
      };
    }

    private mapPendingAction(row: SqliteRow): IAgentPendingAction {
      return {
        _id: String(row.id),
        tenantId: String(row.tenantId),
        projectId: String(row.projectId ?? ''),
        agentKey: String(row.agentKey),
        conversationId: String(row.conversationId),
        ...(row.runId ? { runId: String(row.runId) } : {}),
        kind: String(row.kind) as IAgentPendingAction['kind'],
        sdkId: String(row.sdkId),
        ...(row.toolCallId ? { toolCallId: String(row.toolCallId) } : {}),
        ...(row.toolName ? { toolName: String(row.toolName) } : {}),
        ...(row.args !== null && row.args !== undefined ? { args: this.parseJson<unknown>(row.args, undefined) } : {}),
        ...(row.questions ? { questions: this.parseJson<IAgentPendingAction['questions']>(row.questions, []) } : {}),
        ...(row.allowFreeText !== null && row.allowFreeText !== undefined ? { allowFreeText: Number(row.allowFreeText) === 1 } : {}),
        status: String(row.status) as IAgentPendingAction['status'],
        requestedAt: new Date(row.requestedAt as string),
        expiresAt: row.expiresAt ? new Date(row.expiresAt as string) : null,
        resolvedAt: row.resolvedAt ? new Date(row.resolvedAt as string) : null,
        ...(row.resolvedBy ? { resolvedBy: String(row.resolvedBy) } : {}),
        ...(row.resolution ? { resolution: this.parseJson<IAgentPendingAction['resolution']>(row.resolution, {}) } : {}),
        agentVersion: row.agentVersion === null || row.agentVersion === undefined ? null : Number(row.agentVersion),
        ...(row.usePublished !== null && row.usePublished !== undefined ? { usePublished: Number(row.usePublished) === 1 } : {}),
        ...(row.createdBy ? { createdBy: String(row.createdBy) } : {}),
        ...(row.clientTool ? { clientTool: this.parseJson<NonNullable<IAgentPendingAction['clientTool']>>(row.clientTool, { timeoutSeconds: 60 }) } : {}),
        ...(row.subagent ? { subagent: String(row.subagent) } : {}),
        ...(row.delegationToolCallId ? { delegationToolCallId: String(row.delegationToolCallId) } : {}),
        ...(row.reason ? { reason: this.parseJson<NonNullable<IAgentPendingAction['reason']>>(row.reason, { source: 'other' }) } : {}),
      };
    }

    private mapConversation(row: SqliteRow): IAgentConversation {
      return {
        _id: String(row.id),
        tenantId: String(row.tenantId),
        projectId: String(row.projectId),
        agentKey: String(row.agentKey),
        title: row.title ? String(row.title) : undefined,
        messageCount: row.messageCount !== null && row.messageCount !== undefined ? Number(row.messageCount) : 0,
        ...(row.lastMessageAt ? { lastMessageAt: new Date(row.lastMessageAt as string) } : {}),
        metadata: row.metadata ? this.parseJson(row.metadata, {}) : undefined,
        ...(row.runtimeStatus ? { runtimeStatus: String(row.runtimeStatus) as IAgentConversation['runtimeStatus'] } : {}),
        ...(row.stopReason ? { stopReason: String(row.stopReason) as IAgentConversation['stopReason'] } : {}),
        ...(row.pendingActionIds ? { pendingActionIds: this.parseJson<string[]>(row.pendingActionIds, []) } : {}),
        ...(row.lastEventSeq !== null && row.lastEventSeq !== undefined ? { lastEventSeq: Number(row.lastEventSeq) } : {}),
        ...(row.budget ? { budget: this.parseJson<IAgentConversation['budget']>(row.budget, null) } : {}),
        ...(row.spentUsd !== null && row.spentUsd !== undefined ? { spentUsd: Number(row.spentUsd) } : {}),
        ...(row.transcriptHash ? { transcriptHash: String(row.transcriptHash) } : {}),
        ...(row.scopeKind ? { scopeKind: String(row.scopeKind) as IAgentConversation['scopeKind'] } : {}),
        ...(row.scopeSubject ? { scopeSubject: String(row.scopeSubject) } : {}),
        ...(row.ownerUserId ? { ownerUserId: String(row.ownerUserId) } : {}),
        ...(() => {
          const kbRestricted = row.kbRestricted ? this.parseJson<string[]>(row.kbRestricted, []) : [];
          return kbRestricted.length > 0 ? { kbRestricted } : {};
        })(),
        createdBy: String(row.createdBy),
        createdAt: row.createdAt ? new Date(row.createdAt as string) : undefined,
        updatedAt: row.updatedAt ? new Date(row.updatedAt as string) : undefined,
      };
    }

    private mapStoredMessage(row: SqliteRow): IAgentConversationStoredMessage {
      return messageFromRow(row, row.data ? this.parseJson<Record<string, unknown>>(row.data, {}) : {});
    }

    private mapAgentVersion(row: SqliteRow): IAgentVersion {
      return {
        _id: String(row.id),
        tenantId: String(row.tenantId),
        projectId: String(row.projectId),
        agentId: String(row.agentId),
        agentKey: String(row.agentKey),
        version: Number(row.version),
        snapshot: this.parseJson(row.snapshot, { name: '', config: { modelKey: '' }, status: 'draft' as const }),
        changelog: row.changelog ? String(row.changelog) : undefined,
        publishedBy: String(row.publishedBy),
        createdAt: row.createdAt ? new Date(row.createdAt as string) : undefined,
      };
    }
  };
}
