/**
 * Pending actions: the tool approvals and questions an agent turn pauses on.
 *
 * When the SDK stops a run for a human (`ctx.__awaitingApproval` /
 * `__awaitingUserQuestion`), this module
 *  - turns the pending entries of the SDK state into `agent_pending_actions`
 *    rows (one per approval / question),
 *  - builds the PAUSED STATE — the full resumable SDK state, stored beside the
 *    conversation (`IAgentConversationState.pausedSnapshot`) so the same turn
 *    can continue once every action is answered, and
 *  - keeps the copies that ride on the assistant message and the session event
 *    log in step.
 *
 * Resolving the actions and continuing the turn is `agentActionResolution.ts`.
 */

import type {
    Message as AgentSdkMessage,
    SmartState as AgentSdkSmartState,
    UserQuestionAnswerSet,
    UserQuestionItem,
} from '@cognipeer/agent-sdk';
import { COWORK_APPROVAL_TIMEOUT_MINUTES, isCoworkToolName } from '@/enterprise/cowork';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import type { ConsoleIdentityPerson } from '@/lib/iam/consoleIdentity';
import type {
    AgentResponseFormat,
    DatabaseProvider,
    IAgentApprovalReason,
    IAgentConversation,
    IAgentConversationMessage,
    IAgentConversationStoredMessage,
    IAgentConversationWithMessages,
    IAgentMcpOAuthRequest,
    IAgentMessagePendingAction,
    IAgentPendingAction,
    IAgentPendingActionResolution,
    IAgentUserQuestion,
} from '@/lib/database';
import { delegationCallIdOf } from '@/lib/shared/agentTurnFlow';
import { AgentPendingActionError } from './agentErrors';
import { CLIENT_TOOL_SERVER_GRACE_SECONDS, clientToolMeta } from './agentClientTools';
import { mcpOAuthPendingMeta } from './agentMcpOAuth';
import {
    maxStateBytes,
    decodeStoredState,
    encodeStoredState,
    serializeCarriedState,
    toPlainMessage,
    type AgentTurnOutcome,
} from './agentTurnState';
import type { ResolvedHitlConfig } from './agentHumanInTheLoop';
import type { HitlCallLog } from './agentHitlExceptions';
import type { SessionEventWriter } from './sessionEvents';
import { closePausedTrace, type PausedTraceClosure, type PausedTraceDb } from './pausedTraceClosure';

const logger = createLogger('agents:pending-actions');

// ── Public shape ────────────────────────────────────────────────────────

/** A pending action as clients see it — never the SDK's internal ids or who started the turn. */
export interface PublicPendingAction {
    id: string;
    kind: IAgentPendingAction['kind'];
    toolName?: string;
    /** The sub-agent whose tool call or question this is; absent for the agent's own. */
    subagent?: string;
    /** The delegation tool call the sub-agent's pause belongs to. */
    delegationToolCallId?: string;
    args?: unknown;
    questions?: IAgentPendingAction['questions'];
    allowFreeText?: boolean;
    /** `client_tool`: how long the host page may take. */
    timeoutSeconds?: number;
    status: IAgentPendingAction['status'];
    expiresAt?: string;
    requestedAt: string;
    /** `tool_approval`: why the call waits. */
    reason?: IAgentApprovalReason;
}

export function toPublicPendingAction(action: IAgentPendingAction): PublicPendingAction {
    return {
        id: String(action._id),
        kind: action.kind,
        ...(action.toolName ? { toolName: action.toolName } : {}),
        ...(action.subagent ? { subagent: action.subagent } : {}),
        ...(action.delegationToolCallId ? { delegationToolCallId: action.delegationToolCallId } : {}),
        ...(action.args != null ? { args: action.args } : {}),
        ...(action.questions ? { questions: action.questions } : {}),
        ...(action.allowFreeText != null ? { allowFreeText: action.allowFreeText } : {}),
        ...(action.clientTool ? { timeoutSeconds: action.clientTool.timeoutSeconds } : {}),
        status: action.status,
        ...(action.expiresAt ? { expiresAt: new Date(action.expiresAt).toISOString() } : {}),
        requestedAt: new Date(action.requestedAt).toISOString(),
        ...(action.reason ? { reason: action.reason } : {}),
    };
}

/** The copy of an action carried on the assistant message (history rendering). */
export function toMessagePendingAction(action: IAgentPendingAction): IAgentMessagePendingAction {
    return {
        id: String(action._id),
        kind: action.kind,
        ...(action.toolName ? { toolName: action.toolName } : {}),
        ...(action.subagent ? { subagent: action.subagent } : {}),
        ...(action.delegationToolCallId ? { delegationToolCallId: action.delegationToolCallId } : {}),
        ...(action.args != null ? { args: action.args } : {}),
        ...(action.questions ? { questions: action.questions } : {}),
        ...(action.allowFreeText != null ? { allowFreeText: action.allowFreeText } : {}),
        ...(action.clientTool ? { timeoutSeconds: action.clientTool.timeoutSeconds } : {}),
        status: action.status,
        ...(action.resolution ? { resolution: action.resolution } : {}),
        ...(action.reason ? { reason: action.reason } : {}),
    };
}

/** Data of the `action.required` event. */
export function actionRequiredEventData(action: IAgentPendingAction): Record<string, unknown> {
    return {
        actionId: String(action._id),
        kind: action.kind,
        ...(action.toolName ? { toolName: action.toolName } : {}),
        ...(action.subagent ? { subagent: action.subagent } : {}),
        ...(action.delegationToolCallId ? { delegationToolCallId: action.delegationToolCallId } : {}),
        ...(action.args != null ? { args: action.args } : {}),
        ...(action.questions ? { questions: action.questions } : {}),
        ...(action.allowFreeText != null ? { allowFreeText: action.allowFreeText } : {}),
        ...(action.clientTool ? { timeoutSeconds: action.clientTool.timeoutSeconds } : {}),
        ...(action.expiresAt ? { expiresAt: new Date(action.expiresAt).toISOString() } : {}),
        ...(action.reason ? { reason: action.reason } : {}),
    };
}

// ── The paused state ───────────────────────────────────────────────────

/** Which entry point paused, so the continuation runs with the same source / route. */
export type PauseSource = 'agent' | 'agent-playground';

/**
 * The ctx keys the SDK needs to continue a paused run. Everything else in
 * `ctx` is per-run (live handles, one-run verdicts) and must not be stored.
 */
const RESUME_CTX_KEYS = [
    '__awaitingApproval',
    '__awaitingUserQuestion',
    '__resumeStage',
    '__subagentPending',
    // Where the paused run's trace session left off (agent-sdk ≥ 0.14): the
    // resumed invoke records into the same session instead of opening a new one.
    '__traceContinuation',
] as const;

/**
 * What the turn was asked for beyond the agent's own config: the per-request
 * structured output and the validated variables. They ride with the paused state
 * so the continuation rebuilds the SAME turn (same schema, same prompt values)
 * whoever answers the pause.
 */
export interface PausedTurnOptions {
    responseFormat?: AgentResponseFormat;
    variables?: Record<string, unknown>;
    /** False when the variables taken from outside were kept out of the system prompt (external content). */
    variablesInPrompt?: boolean;
    /** With `variablesInPrompt: false`: the names of `variables` that still fill the system prompt. */
    literalVariables?: string[];
    /** Who the turn is for: MCP servers and connected agents set up for Console identity get tokens for this person, not the approver. */
    identity?: ConsoleIdentityPerson;
}

interface PausedEnvelope {
    v: 1;
    source: PauseSource;
    state: Record<string, unknown>;
    turn?: PausedTurnOptions;
}

/**
 * The state fields a continuation needs. Messages are plain-ified (the SDK's
 * LangChain-flavoured objects carry dead weight) but NOT repaired: the unanswered
 * tool call the pause is waiting on has to stay in the transcript.
 */
const PAUSED_STATE_FIELDS = [
    'toolHistory',
    'toolHistoryArchived',
    'summaries',
    'summaryRecords',
    'plan',
    'planVersion',
    'pendingApprovals',
    'pendingUserQuestions',
] as const;

/**
 * Serializes the state of a paused run, or null when it does not fit in
 * `maxBytes` — the caller then does not pause (see `openPause`). The paused
 * copy shares a document with the normal snapshot, so `openPause` passes what
 * is left of the cap (`maxStateBytes`) after that one.
 */
export function serializePausedState(
    state: AgentSdkSmartState | undefined,
    source: PauseSource,
    maxBytes: number = maxStateBytes(),
    turn?: PausedTurnOptions,
): string | null {
    if (!state) return null;
    const raw = state as unknown as Record<string, unknown>;
    const stored: Record<string, unknown> = {
        // The system prompt is rebuilt from the config on resume.
        messages: ((raw.messages as unknown[]) ?? [])
            .map(toPlainMessage)
            .filter((message): message is AgentSdkMessage => message !== null && message.role !== 'system'),
    };
    for (const field of PAUSED_STATE_FIELDS) {
        if (raw[field] !== undefined) stored[field] = raw[field];
    }
    const ctx = (raw.ctx ?? {}) as Record<string, unknown>;
    const resumeCtx: Record<string, unknown> = {};
    for (const key of RESUME_CTX_KEYS) {
        if (ctx[key] !== undefined) resumeCtx[key] = ctx[key];
    }
    stored.ctx = resumeCtx;

    const hasTurn = Boolean(turn && (turn.responseFormat || turn.variables || turn.variablesInPrompt === false || turn.identity));
    // Stored compressed like the normal snapshot; `maxBytes` is a budget on the stored form.
    const text = encodeStoredState(JSON.stringify({ v: 1, source, state: stored, ...(hasTurn ? { turn } : {}) } satisfies PausedEnvelope));
    return text.length <= maxBytes ? text : null;
}

export function parsePausedState(text: string): { source: PauseSource; state: AgentSdkSmartState; turn?: PausedTurnOptions } | null {
    try {
        const parsed = JSON.parse(decodeStoredState(text)) as PausedEnvelope;
        if (!parsed || parsed.v !== 1 || typeof parsed.state !== 'object' || !parsed.state) return null;
        return {
            source: parsed.source === 'agent-playground' ? 'agent-playground' : 'agent',
            state: parsed.state as unknown as AgentSdkSmartState,
            ...(parsed.turn && typeof parsed.turn === 'object' ? { turn: parsed.turn } : {}),
        };
    } catch {
        return null;
    }
}

// ── Pending entries → rows ────────────────────────────────────────────

interface PauseEntry {
    kind: IAgentPendingAction['kind'];
    sdkId: string;
    toolCallId?: string;
    toolName?: string;
    /** The sub-agent that asked, when the SDK surfaced a child's pause. */
    subagent?: string;
    /** The delegating tool call the child's pause belongs to (`__subagent.parentToolCallId`). */
    delegationToolCallId?: string;
    args?: unknown;
    questions?: IAgentUserQuestion[];
    allowFreeText?: boolean;
    /** `client_tool`: how long the host page may take. */
    timeoutSeconds?: number;
    /** `tool_approval`: the approval prompt the SDK stored with it (the tool's own wording, or why the agent's settings ask). */
    prompt?: string;
}

/**
 * The sub-agent the SDK tagged a surfaced child pause with. The delegation it names is the
 * CALL (what a page matches it to): the SDK's own key for one child of a parallel call,
 * `<call>#<index>`, is cut back to the call.
 */
function subagentField(entry: { metadata?: Record<string, unknown> }): { subagent?: string; delegationToolCallId?: string } {
    const tag = entry.metadata?.__subagent as { name?: unknown; parentToolCallId?: unknown } | undefined;
    if (typeof tag?.name !== 'string' || !tag.name) return {};
    return {
        subagent: tag.name,
        ...(typeof tag.parentToolCallId === 'string' && tag.parentToolCallId ? { delegationToolCallId: delegationCallIdOf(tag.parentToolCallId) } : {}),
    };
}

/** The approvals, questions and client tool calls the SDK state is waiting on. */
export function collectPauseEntries(state: AgentSdkSmartState | undefined): PauseEntry[] {
    const entries: PauseEntry[] = [];
    for (const approval of state?.pendingApprovals ?? []) {
        if (approval.status !== 'pending') continue;
        entries.push({
            kind: 'tool_approval',
            sdkId: approval.id,
            toolCallId: approval.toolCallId,
            toolName: approval.toolName,
            ...subagentField(approval),
            args: approval.args,
            ...(typeof approval.metadata?.prompt === 'string' && approval.metadata.prompt ? { prompt: approval.metadata.prompt } : {}),
        });
    }
    for (const question of state?.pendingUserQuestions ?? []) {
        if (question.status !== 'pending') continue;
        // An MCP call that waits for the person to connect their own account.
        const mcpOAuth = mcpOAuthPendingMeta(question as { metadata?: Record<string, unknown> });
        if (mcpOAuth) {
            const request: IAgentMcpOAuthRequest = {
                serverId: mcpOAuth.serverId,
                serverKey: mcpOAuth.serverKey,
                serverName: mcpOAuth.serverName,
                reason: mcpOAuth.reason,
            };
            entries.push({
                kind: 'mcp_oauth',
                sdkId: question.id,
                toolCallId: question.toolCallId,
                toolName: mcpOAuth.toolName,
                args: request,
            });
            continue;
        }
        // A tool the embedding page runs: its call, not a question, waits for the answer.
        const clientTool = clientToolMeta(question as { metadata?: Record<string, unknown> });
        if (clientTool) {
            entries.push({
                kind: 'client_tool',
                sdkId: question.id,
                toolCallId: question.toolCallId,
                toolName: clientTool.name,
                args: clientTool.args,
                timeoutSeconds: clientTool.timeoutSeconds,
            });
            continue;
        }
        entries.push({
            kind: 'user_question',
            sdkId: question.id,
            toolCallId: question.toolCallId,
            toolName: question.toolName,
            ...subagentField(question as { metadata?: Record<string, unknown> }),
            questions: question.questions as unknown as IAgentUserQuestion[],
            allowFreeText: question.allowFreeText,
        });
    }
    return entries;
}

type PendingDb = Pick<DatabaseProvider, 'createAgentPendingActions'>;

export interface OpenPauseInput {
    state: AgentSdkSmartState | undefined;
    source: PauseSource;
    tenantId: string;
    projectId: string;
    agentKey: string;
    conversationId: string;
    runId?: string;
    hitl: ResolvedHitlConfig;
    /** What the run's approval gates decided: why each tool call waits. */
    approvalLog?: Pick<HitlCallLog, 'reasonFor'>;
    /** The version the paused turn ran (null = the draft), so the continuation rebuilds the same agent. */
    agentVersion: number | null;
    usePublished: boolean;
    /** The request-level structured output / variables the continuation must apply again. */
    turn?: PausedTurnOptions;
    /** Who started the turn. */
    createdBy: string;
}

export interface OpenedPause {
    /** The paused state, to store as `pausedSnapshot`. */
    snapshot: string;
    actions: IAgentPendingAction[];
}

/** Why a pause could not be opened — shown as a warning on the message. */
export const PAUSE_UNAVAILABLE_WARNING =
    'The run stopped for a human but its state is too large to keep, so it cannot be continued.';

/**
 * The outcome of a turn whose pause could not be opened: the run is over, not
 * "waiting" and not a quiet end of turn — the message, the session and the API
 * response all say it failed, and why. A paused run with no action to answer
 * used to end as `end_turn` with the reason buried in a warning line.
 */
export function pauseUnavailableOutcome(outcome: AgentTurnOutcome): AgentTurnOutcome & { stopReason: 'error'; stopDetail: string } {
    return { ...outcome, stopReason: 'error', stopDetail: PAUSE_UNAVAILABLE_WARNING, partial: true };
}

/**
 * Creates one `agent_pending_actions` row per pending SDK approval / question
 * and returns them with the paused state to store. Null — nothing is created —
 * when the run cannot be continued: the state does not fit, or the SDK stopped
 * for a reason that has no action to answer. The caller then keeps today's
 * behaviour (a message that says it stopped).
 */
export async function openPause(db: PendingDb, input: OpenPauseInput): Promise<OpenedPause | null> {
    const entries = collectPauseEntries(input.state);
    if (entries.length === 0) return null;
    // Both copies are stored in one document capped at `maxStateBytes()`. A normal
    // snapshot that does not fit is deleted on save, which would drop the paused
    // copy too — so neither case may leave approval cards that cannot be resumed.
    const cap = maxStateBytes();
    const normal = serializeCarriedState(input.state);
    const snapshot = normal === null
        ? null
        : serializePausedState(input.state, input.source, cap - normal.length, input.turn);
    if (!snapshot) {
        logger.warn('Paused run state is too large to store; not pausing', {
            conversationId: input.conversationId,
            normalSnapshotBytes: normal?.length ?? null,
            pausedBudgetBytes: normal === null ? 0 : cap - normal.length,
            maxStateBytes: cap,
        });
        return null;
    }
    const now = new Date();
    const expiresAt = input.hitl.timeoutMinutes > 0
        ? new Date(now.getTime() + input.hitl.timeoutMinutes * 60_000)
        : null;
    // A Cowork approval waits at most its own time, however long the agent's approvals wait (the approval is bound to
    // the device and the policy of the moment it was asked).
    const coworkEnds = new Date(now.getTime() + COWORK_APPROVAL_TIMEOUT_MINUTES * 60_000);
    const coworkExpiresAt = expiresAt && expiresAt < coworkEnds ? expiresAt : coworkEnds;
    const actions = await db.createAgentPendingActions(entries.map((entry) => ({
        tenantId: input.tenantId,
        projectId: input.projectId,
        agentKey: input.agentKey,
        conversationId: input.conversationId,
        ...(input.runId ? { runId: input.runId } : {}),
        kind: entry.kind,
        sdkId: entry.sdkId,
        ...(entry.toolCallId ? { toolCallId: entry.toolCallId } : {}),
        ...(entry.toolName ? { toolName: entry.toolName } : {}),
        ...(entry.subagent ? { subagent: entry.subagent } : {}),
        ...(entry.delegationToolCallId ? { delegationToolCallId: entry.delegationToolCallId } : {}),
        ...(entry.args !== undefined ? { args: entry.args } : {}),
        ...(entry.questions ? { questions: entry.questions } : {}),
        ...(entry.allowFreeText !== undefined ? { allowFreeText: entry.allowFreeText } : {}),
        status: 'pending' as const,
        requestedAt: now,
        // A page gets its own tool's timeout (plus a little for the round trip), not the approvals' one; a sign-in
        // the deployment's (MCP_OAUTH_AUTHORIZE_TIMEOUT_SECONDS).
        expiresAt: entry.kind === 'client_tool' && entry.timeoutSeconds !== undefined
            ? new Date(now.getTime() + (entry.timeoutSeconds + CLIENT_TOOL_SERVER_GRACE_SECONDS) * 1000)
            : entry.kind === 'mcp_oauth'
                ? new Date(now.getTime() + getConfig().mcp.oauth.authorizeTimeoutSeconds * 1000)
                : entry.kind === 'tool_approval' && isCoworkToolName(entry.toolName)
                    ? coworkExpiresAt
                    : expiresAt,
        ...(entry.kind === 'client_tool' && entry.timeoutSeconds !== undefined ? { clientTool: { timeoutSeconds: entry.timeoutSeconds } } : {}),
        ...(entry.kind === 'tool_approval' ? approvalReasonField(entry, input.approvalLog) : {}),
        agentVersion: input.agentVersion,
        usePublished: input.usePublished,
        createdBy: input.createdBy,
    })));
    return { snapshot, actions };
}

/**
 * Why a tool call waits: what the agent's approval settings decided for it, or,
 * when something else asked (a skill script, a guardrail), the prompt it gave.
 */
function approvalReasonField(entry: PauseEntry, log: Pick<HitlCallLog, 'reasonFor'> | undefined): { reason?: IAgentApprovalReason } {
    const decided = log?.reasonFor(entry.toolName, entry.args);
    if (decided) return { reason: decided };
    return entry.prompt ? { reason: { source: 'other', text: entry.prompt.slice(0, 500) } } : {};
}

// ── Answers ─────────────────────────────────────────────────────────────

/**
 * The public answer body (`{ "<question text>": "value" | ["v1", "v2"] }`) in
 * the SDK's shape. A value that names one of the question's options is a
 * selection; anything else is the user's own words (`freeText`), which the SDK
 * accepts or refuses according to the question's `allowFreeText`.
 */
export function toSdkAnswerSet(
    questions: UserQuestionItem[],
    answers: Record<string, string | string[]> | undefined,
): UserQuestionAnswerSet {
    const out: UserQuestionAnswerSet = {};
    for (const question of questions) {
        const raw = answers?.[question.question] ?? (question.header ? answers?.[question.header] : undefined);
        if (raw === undefined || raw === null) continue;
        const given = (Array.isArray(raw) ? raw : [raw]).map(String).filter((value) => value.trim() !== '');
        if (given.length === 0) continue;
        const allowed = new Set((question.options ?? []).map((option) => option.value ?? option.label));
        const picked = given.filter((value) => allowed.has(value));
        const typed = given.filter((value) => !allowed.has(value));
        out[question.question] = { values: picked, ...(typed.length > 0 ? { freeText: typed.join('\n') } : {}) };
    }
    return out;
}

/** A paused run could not be continued (its state is gone, or not every action is answered). */
export class AgentResumeError extends Error {
    readonly status: number;
    /** The stored state is gone for good, so the session is not waiting for anything any more. */
    readonly stateLost: boolean;

    constructor(message: string, status = 409, options: { stateLost?: boolean } = {}) {
        super(message);
        this.name = 'AgentResumeError';
        this.status = status;
        this.stateLost = options.stateLost === true;
    }
}

// ── New message while an action is open ───────────────────────────────

type PolicyDb = Pick<DatabaseProvider, 'listAgentPendingActions'>;

/**
 * The still-open actions that block a new message under `reject`. Empty when
 * the conversation is not waiting on anything — including a conversation whose
 * status says `requires_action` but whose actions are all answered (a
 * continuation that never ran must not lock the session forever).
 */
export async function blockingPendingActions(
    db: PolicyDb,
    conversation: Pick<IAgentConversation, '_id' | 'runtimeStatus'>,
): Promise<IAgentPendingAction[]> {
    if (conversation.runtimeStatus !== 'requires_action') return [];
    return db.listAgentPendingActions(String(conversation._id), { status: 'pending' });
}

/** Throws `AgentPendingActionError` when the agent's policy rejects a message while an action is open. */
export async function assertNoBlockingPending(
    db: PolicyDb,
    conversation: Pick<IAgentConversation, '_id' | 'runtimeStatus'>,
    hitl: ResolvedHitlConfig,
): Promise<void> {
    if (hitl.onUserMessageWhilePending !== 'reject') return;
    const open = await blockingPendingActions(db, conversation);
    if (open.length > 0) throw new AgentPendingActionError(open.map((action) => String(action._id)));
}

// ── Message-snapshot + row bookkeeping shared by resolve / cancel / expire ──

/** The assistant messages' `pendingActions` copies, with `id`'s status / resolution updated. */
export function updateMessageSnapshots<T extends IAgentConversationMessage>(
    messages: T[],
    updates: Map<string, { status: IAgentPendingAction['status']; resolution?: IAgentPendingActionResolution }>,
): T[] {
    return messages.map((message) => {
        if (!message.pendingActions?.some((action) => updates.has(action.id))) return message;
        return {
            ...message,
            pendingActions: message.pendingActions.map((action) => {
                const update = updates.get(action.id);
                return update
                    ? { ...action, status: update.status, ...(update.resolution ? { resolution: update.resolution } : {}) }
                    : action;
            }),
        };
    });
}

/**
 * `updateMessageSnapshots` written to the message store: only the messages whose copies changed are written back
 * (each in its place). Returns the transcript as it now reads.
 */
export async function storeMessageSnapshots(
    db: Pick<DatabaseProvider, 'replaceAgentConversationMessage'>,
    conversationId: string,
    messages: IAgentConversationStoredMessage[],
    updates: Map<string, { status: IAgentPendingAction['status']; resolution?: IAgentPendingActionResolution }>,
): Promise<IAgentConversationStoredMessage[]> {
    const next = updateMessageSnapshots(messages, updates);
    for (let index = 0; index < next.length; index += 1) {
        if (next[index] !== messages[index]) await db.replaceAgentConversationMessage(conversationId, next[index].seq, next[index]);
    }
    return next;
}

/**
 * How many of a session's latest messages are read for the copies of its actions: the copies ride on the messages of
 * the turn that paused, which is the last one (a new message while it waits is refused, or cancels the actions first).
 */
const ACTION_SNAPSHOT_SCAN = 50;

/** `storeMessageSnapshots` on the session's latest messages, read from the store: for a caller without the transcript. */
export async function storeLatestMessageSnapshots(
    db: Pick<DatabaseProvider, 'listAgentConversationMessages' | 'replaceAgentConversationMessage'>,
    conversationId: string,
    updates: Map<string, { status: IAgentPendingAction['status']; resolution?: IAgentPendingActionResolution }>,
): Promise<void> {
    const latest = await db.listAgentConversationMessages(conversationId, { latest: true, limit: ACTION_SNAPSHOT_SCAN });
    await storeMessageSnapshots(db, conversationId, latest, updates);
}

/** Data of an `action.resolved` event. */
export function actionResolvedEventData(
    action: IAgentPendingAction,
    detail: {
        decision?: 'allow' | 'deny';
        cancelled?: boolean;
        expired?: boolean;
        /** `client_tool`: the page answered with a result (true) or an error / nothing (false). */
        ok?: boolean;
        durationMs?: number;
        timedOut?: boolean;
        resolvedBy: string;
        channel: string;
    },
): Record<string, unknown> {
    return {
        actionId: String(action._id),
        kind: action.kind,
        ...(action.kind === 'client_tool' && action.toolName ? { toolName: action.toolName } : {}),
        ...(detail.decision ? { decision: detail.decision } : {}),
        ...(detail.cancelled ? { cancelled: true } : {}),
        ...(detail.expired ? { expired: true } : {}),
        ...(detail.ok !== undefined ? { ok: detail.ok } : {}),
        ...(detail.durationMs !== undefined ? { durationMs: detail.durationMs } : {}),
        ...(detail.timedOut ? { timedOut: true } : {}),
        resolvedBy: detail.resolvedBy,
        channel: detail.channel,
    };
}

/** Who cancelled the open actions, for the row and the `action.resolved` event. */
const NEW_MESSAGE_CANCEL = 'system:new_message';

/**
 * Cancels every open action of the conversation because a new message arrives
 * (`onUserMessageWhilePending: 'cancel_pending'`) — or, with `resolvedBy`, for
 * another system reason (the background run that was waiting on them was
 * cancelled): rows → `cancelled`, the message copies updated, the paused state
 * dropped. The normal (repaired) snapshot stays, so the next turn simply loses
 * the unanswered call.
 *
 * Returns the conversation with its messages as they now read.
 */
export async function cancelPendingForNewMessage<T extends IAgentConversation>(
    db: Pick<DatabaseProvider,
        'listAgentPendingActions' | 'updateAgentPendingAction' | 'replaceAgentConversationMessage'
        | 'listAgentConversationMessages' | 'findAgentConversationState' | 'saveAgentConversationState'> & Partial<PausedTraceDb>,
    conversation: T,
    emit?: SessionEventWriter['emit'],
    resolvedBy: string = NEW_MESSAGE_CANCEL,
): Promise<T> {
    if (conversation.runtimeStatus !== 'requires_action') return conversation;
    const conversationId = String(conversation._id);
    const open = await db.listAgentPendingActions(conversationId, { status: 'pending' });

    const updates = new Map<string, { status: IAgentPendingAction['status']; resolution?: IAgentPendingActionResolution }>();
    for (const action of open) {
        const cancelled = await db.updateAgentPendingAction(String(action._id), {
            status: 'cancelled',
            resolvedAt: new Date(),
            resolvedBy,
            resolution: { cancelled: true },
        });
        if (!cancelled) continue;
        updates.set(String(action._id), { status: 'cancelled', resolution: { cancelled: true } });
        emit?.('action.resolved', actionResolvedEventData(action, {
            cancelled: true,
            resolvedBy,
            channel: 'system',
        }));
    }

    // A caller holding the transcript gets it back with the copies updated; one without it has the latest messages
    // of the store updated.
    let current = conversation;
    if (updates.size > 0) {
        const held = (conversation as Partial<IAgentConversationWithMessages>).messages;
        if (Array.isArray(held)) {
            current = { ...conversation, messages: await storeMessageSnapshots(db, conversationId, held, updates) };
        } else {
            await storeLatestMessageSnapshots(db, conversationId, updates);
        }
    }
    await dropPausedSnapshot(db, conversationId, {
        outcome: 'cancelled',
        resolvedBy,
        actions: open.filter((action) => updates.has(String(action._id))),
        projectId: conversation.projectId,
        tenantId: conversation.tenantId,
    });
    return current;
}

/**
 * Removes the paused state, keeping the normal snapshot. The run it held will
 * not resume, so its trace session is closed with the step that ended the wait
 * (`closure`) — otherwise it would read "paused" forever.
 */
export async function dropPausedSnapshot(
    db: Pick<DatabaseProvider, 'findAgentConversationState' | 'saveAgentConversationState'> & Partial<PausedTraceDb>,
    conversationId: string,
    closure?: PausedTraceClosure & { projectId: string; tenantId: string; tenantDbName?: string },
): Promise<void> {
    try {
        const stored = await db.findAgentConversationState(conversationId);
        if (!stored?.pausedSnapshot) return;
        if (closure && closure.actions.length > 0 && db.findAgentTracingSessionById && db.updateAgentTracingSession && db.createAgentTracingEvent) {
            const paused = parsePausedState(stored.pausedSnapshot);
            await closePausedTrace(db as PausedTraceDb, {
                projectId: closure.projectId,
                tenantId: closure.tenantId,
                tenantDbName: closure.tenantDbName,
                pausedCtx: (paused?.state as { ctx?: unknown } | undefined)?.ctx,
                closure,
            });
        }
        const { pausedSnapshot: _dropped, _id, createdAt: _c, updatedAt: _u, ...rest } = stored;
        void _dropped; void _id; void _c; void _u;
        await db.saveAgentConversationState(rest);
    } catch (error) {
        logger.warn('Could not drop the paused state', { conversationId, error: error instanceof Error ? error.message : String(error) });
    }
}
