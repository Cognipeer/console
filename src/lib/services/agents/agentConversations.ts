/**
 * Agent conversation records: create, read, list and delete.
 */

import { type DatabaseProvider, type IAgentSessionBudget, type IAgentConversation, type IAgentConversationStoredMessage, runWithTenantScope } from '@/lib/database';
import { createLogger } from '@/lib/core/logger';
import { sealSessionRuntimeContext, type AgentRuntimeContext } from '@/lib/services/runtimeContext';
import { deleteSessionMemories } from '@/lib/services/memory/memoryService';
import { agentSessionBudget, withSessionSpend } from './sessionBudget';
import { normalizeStaleRunningStatus, normalizeStaleRunningStatuses } from './sessionRuntime';
import { destroyConversationSandbox } from './agentSandboxTools';
import { deleteConversationFiles } from './sessionFiles';
import { deleteRoomRecords } from '@/enterprise/agent-rooms';
import { getCanvasHost } from '@/enterprise/canvas';
import {
    clearPendingCleanup,
    recordPendingCleanup,
    resumePendingCleanups,
    type ResumeOutcome,
} from '@/lib/retention/pendingCleanup';

const logger = createLogger('agent:conversations');

// ── Conversation CRUD ────────────────────────────────────────────────

/**
 * Where a conversation came from, stored as `metadata.source`. Only
 * `console` sessions — the ones a person started from the dashboard to try the
 * agent — can be continued from the UI; the rest are real traffic (or a
 * run's own bookkeeping) and are shown read-only. Records written before this
 * existed carry no source. `portal` is end-user traffic through an enterprise
 * portal page (/p/<key>): real usage, so read-only in the Studio like the rest.
 */
export type AgentConversationSource = 'console' | 'api' | 'a2a' | 'trigger' | 'evaluation' | 'redteam' | 'portal' | 'slack' | 'teams';

export async function createConversation(
    tenantDbName: string,
    tenantId: string,
    projectId: string,
    userId: string,
    agentKey: string,
    title?: string,
    /** Session-level context — applied to every turn, see `executePlaygroundChatLocal`. */
    metadata?: Record<string, unknown>,
    /**
     * The session's spend budget. Absent = the agent's own default
     * (`config.budget`); `null` = none, whatever the agent's default.
     */
    budget?: IAgentSessionBudget | null,
): Promise<IAgentConversation> {
    return runWithTenantScope(tenantDbName, async (db) => {
        const sessionBudget = budget === undefined
            ? agentSessionBudget((await db.findAgentByKey(agentKey, projectId))?.config)
            : budget ?? undefined;

        // The session's runtime context carries downstream credentials (header values): stored sealed, never in plaintext.
        const stored = metadata?.runtimeContext
            ? { ...metadata, runtimeContext: sealSessionRuntimeContext(metadata.runtimeContext as AgentRuntimeContext) }
            : metadata;
        return db.createAgentConversation({
            tenantId,
            projectId,
            agentKey,
            title: title || 'New conversation',
            ...(stored && Object.keys(stored).length > 0 ? { metadata: stored } : {}),
            ...(sessionBudget ? { budget: sessionBudget, spentUsd: 0 } : {}),
            createdBy: userId,
        });
    });
}

export async function getConversationById(
    tenantDbName: string,
    conversationId: string,
): Promise<IAgentConversation | null> {
    return runWithTenantScope(tenantDbName, async (db) => {
        const conversation = await db.findAgentConversationById(conversationId);
        // A "running" session whose turn died (process crash) reads as ended.
        return conversation ? withSessionSpend(await normalizeStaleRunningStatus(db, conversation)) : null;
    });
}

/** A conversation's whole transcript, in order (the message store; empty for an unknown conversation). */
export async function getConversationMessages(
    tenantDbName: string,
    conversationId: string,
): Promise<IAgentConversationStoredMessage[]> {
    return runWithTenantScope(tenantDbName, (db) => db.listAgentConversationMessages(conversationId));
}

/** One message of a conversation by its place in the transcript; null when there is none. */
export async function getConversationMessage(
    tenantDbName: string,
    conversationId: string,
    seq: number,
): Promise<IAgentConversationStoredMessage | null> {
    if (!Number.isInteger(seq) || seq < 0) return null;
    return runWithTenantScope(tenantDbName, (db) => db.findAgentConversationMessage(conversationId, { seq }));
}

export async function listConversations(
    tenantDbName: string,
    agentKey: string,
    filters?: { projectId?: string; limit?: number; skip?: number; createdBy?: string },
): Promise<IAgentConversation[]> {
    return runWithTenantScope(tenantDbName, async (db) => {
        return normalizeStaleRunningStatuses(db, await db.listAgentConversations(agentKey, filters));
    });
}

export interface DeleteConversationOptions {
    /**
     * Retention: deletes the conversation row only if it still qualifies (idle, past the cut-off), in one statement,
     * and says whether it did. Taken before anything that belongs to the conversation is removed: a conversation that
     * changed since it was selected (a turn started) is left whole.
     */
    claim?: (db: DatabaseProvider) => Promise<boolean>;
}

export async function deleteConversation(
    tenantDbName: string,
    conversationId: string,
    options: DeleteConversationOptions = {},
): Promise<boolean> {
    return runWithTenantScope(tenantDbName, async (db) => {
        const conversation = await db.findAgentConversationById(conversationId);
        if (options.claim) {
            if (!conversation) return false;
            // What the cleanup needs is written down before the row goes: once the row is gone no sweep finds it again,
            // so a cleanup that fails part-way is finished from this record (resumeConversationCleanups).
            await recordPendingCleanup(db, CLEANUP_TARGET, conversationId, cleanupRecord(conversation));
            if (!(await options.claim(db))) {
                await clearPendingCleanup(db, CLEANUP_TARGET, conversationId);
                return false;
            }
            // The row is gone: a turn starting from here finds no conversation. Its state, event log, approvals and
            // feedback go next, then the rest.
            await cleanUpClaimed(db, tenantDbName, conversationId, conversation);
            await clearPendingCleanup(db, CLEANUP_TARGET, conversationId);
            return true;
        }
        await deleteBelongings(db, tenantDbName, conversationId, conversation);
        return db.deleteAgentConversation(conversationId);
    });
}

/** The retention target whose pending cleanups these are (src/lib/retention/pendingCleanup.ts). */
const CLEANUP_TARGET = 'agent_conversations';

/** What the cleanup of a claimed conversation reads from it: where its belongings are, no content. */
interface ConversationCleanupRecord {
    tenantId: string;
    projectId: string | null;
    agentKey: string;
    sandboxInstanceId: string | null;
}

function cleanupRecord(conversation: IAgentConversation): Record<string, unknown> {
    const sandbox = conversation.metadata?.sandbox as { instanceId?: unknown } | undefined;
    const record: ConversationCleanupRecord = {
        tenantId: conversation.tenantId,
        projectId: conversation.projectId ?? null,
        agentKey: conversation.agentKey,
        sandboxInstanceId: typeof sandbox?.instanceId === 'string' ? sandbox.instanceId : null,
    };
    return { ...record };
}

/** The conversation as far as its cleanup needs it, from its record. */
function fromCleanupRecord(conversationId: string, record: ConversationCleanupRecord): IAgentConversation {
    return {
        _id: conversationId,
        tenantId: record.tenantId,
        projectId: record.projectId ?? undefined,
        agentKey: record.agentKey,
        ...(record.sandboxInstanceId ? { metadata: { sandbox: { instanceId: record.sandboxInstanceId } } } : {}),
    } as IAgentConversation;
}

/**
 * Everything of a claimed conversation (its row already gone): child rows, then the rest. Safe to repeat. Strict: a
 * part that fails throws (after the other parts ran), so the cleanup record stays and the next sweep runs it again.
 */
async function cleanUpClaimed(
    db: DatabaseProvider,
    tenantDbName: string,
    conversationId: string,
    conversation: IAgentConversation,
): Promise<void> {
    await db.deleteAgentConversation(conversationId);
    await deleteBelongings(db, tenantDbName, conversationId, conversation, { strict: true });
}

/**
 * Retention: finishes the cleanups of claimed conversations that failed part-way, until `deadline`. A conversation
 * whose row is still there was never claimed: its record is dropped and nothing is deleted. A cleanup that fails again
 * keeps its record and does not stop the others.
 */
export async function resumeConversationCleanups(
    tenantDbName: string,
    options: { pageSize: number; deadline: number },
): Promise<ResumeOutcome> {
    return runWithTenantScope(tenantDbName, (db) => resumePendingCleanups<ConversationCleanupRecord>(db, CLEANUP_TARGET, options, {
        rowExists: async (rowId) => Boolean(await db.findAgentConversationById(rowId)),
        finish: (rowId, record) => cleanUpClaimed(db, tenantDbName, rowId, fromCleanupRecord(rowId, record)),
        onFailure: (rowId, error) => logger.warn('The cleanup of a deleted conversation failed again; retried by the next sweep', {
            conversationId: rowId,
            error: error instanceof Error ? error.message : String(error),
        }),
    }));
}

/**
 * What belongs to a conversation outside its own row and child rows. Best effort for a user's delete (a part that
 * fails is logged). `strict` (a retention cleanup, which has a record to retry from): every part runs, then the first
 * failure is thrown.
 */
async function deleteBelongings(
    db: DatabaseProvider,
    tenantDbName: string,
    conversationId: string,
    conversation: IAgentConversation | null,
    options: { strict?: boolean } = {},
): Promise<void> {
    const strict = Boolean(options.strict);
    const failures: unknown[] = [];
    const part = async (run: () => Promise<unknown>) => {
        try {
            await run();
        } catch (error) {
            if (!strict) throw error;
            failures.push(error);
        }
    };
    // A persistent agent sandbox belongs to its conversation and goes with it.
    if (conversation?.metadata?.sandbox) {
        await part(() => destroyConversationSandbox({ tenantDbName, tenantId: conversation.tenantId, conversation }, { strict }));
    }
    // So do the files attached to it (object, markdown and row).
    if (conversation) await part(() => deleteConversationFiles(tenantDbName, conversation));
    // And the copies derived from it: what it wrote to its session memory, and the analysis results about it.
    if (conversation) await part(() => deleteDerivedCopies(db, tenantDbName, conversation, { strict }));
    // And a room's pointer, people, routes and queued messages.
    await part(() => deleteRoomRecords(db, conversationId));
    // And the canvases it made (versions and links), and its links to others (module `canvas`, through its seam).
    await part(async () => getCanvasHost()?.deleteConversationCanvases(db, conversationId));
    // And its repeating reminders end: none keeps a place under the person's cap, nothing of them starts.
    if (conversation) await part(async () => (await import('./agentReminderSeries')).endReminderSeriesOfSession(db, conversation));
    if (failures.length > 0) throw failures[0];
}

/** Far enough ahead that every row's `createdAt` is before it (as a Date and as an ISO string). */
const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');
const DERIVED_DELETE_BATCH = 500;

/**
 * A conversation's derived copies: its session-scoped memories (vectors included) and the analysis results whose
 * source is this session. Best effort: a failure is logged and the conversation is still deleted. `strict`: both are
 * tried, then the first failure is thrown (a retention cleanup runs again from its record).
 */
async function deleteDerivedCopies(
    db: DatabaseProvider,
    tenantDbName: string,
    conversation: IAgentConversation,
    options: { strict?: boolean } = {},
): Promise<void> {
    const conversationId = String(conversation._id);
    let failure: unknown;
    try {
        await deleteSessionMemories(tenantDbName, conversation.tenantId, conversation.projectId ?? '', conversationId, options);
    } catch (error) {
        failure ??= error;
        logger.warn('Could not delete the session memory of a deleted conversation', {
            conversationId,
            error: error instanceof Error ? error.message : String(error),
        });
    }
    try {
        const filter = {
            timeField: 'createdAt',
            before: END_OF_TIME,
            where: [
                { field: 'sourceKind', in: ['agent_session'] },
                { field: 'sourceId', in: [conversationId] },
            ],
        };
        while ((await db.retentionDeleteBatch('analysis_results', filter, DERIVED_DELETE_BATCH)) >= DERIVED_DELETE_BATCH) {
            // a session has few results; loop for the rare large one
        }
    } catch (error) {
        failure ??= error;
        logger.warn('Could not delete the analysis results of a deleted conversation', {
            conversationId,
            error: error instanceof Error ? error.message : String(error),
        });
    }
    if (options.strict && failure !== undefined) throw failure;
}
