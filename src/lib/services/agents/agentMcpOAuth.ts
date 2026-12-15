/**
 * "Connect your account": an agent turn in front of a person pauses when an MCP server that uses each person's own
 * OAuth account has no usable connection for them, and goes on once they connected it.
 *
 * How it works (the same pause/resume as a client tool, `agentClientTools.ts`):
 *  1. The MCP tool's call fails with `auth_required` for the person's own connection (not connected, or it needs a
 *     new sign-in), and the person can be asked (`mcpOAuthCanAsk`: portal, console chat, playground). Instead of the
 *     error, the executor records a pending entry on the SDK state (`pendingUserQuestions`, marked
 *     `metadata.mcpOAuth`) and the loop stops. The console turns it into an `mcp_oauth` pending action whose `args`
 *     carry what the card needs ({@link IAgentMcpOAuthRequest}); it expires after
 *     `MCP_OAUTH_AUTHORIZE_TIMEOUT_SECONDS`.
 *  2. The card starts the person's own sign-in ("My connections", `/api/users/me/mcp-connections/:id/connect`). When
 *     it is done the page answers `{ connected: true }`; the console checks that the person who started the turn has
 *     an active connection to that server now. `{ cancelled: true }` gives it up.
 *  3. The continuation applies the answer here ({@link resolveMcpOAuthState}): connected, the tool call is left
 *     open and the SDK runs it again, with the new connection; given up or timed out, the call gets an error result
 *     the model reads.
 *
 * Nothing about the connection crosses the page: the card gets the server's id, key, name and why; the tokens stay
 * in the console. A tool whose account is each person's own in another module (a personal connector) pauses the
 * same way ({@link personalAccountPauseRequestOf}): its card names that account's id (`@/enterprise/personal-accounts`),
 * which "My connections" and the portals connect like a server. A sub-agent's call pauses the same way: the SDK hands the child's entry up to the run (marked
 * `metadata.__subagent`) and resumes the child with the answer ({@link mcpOAuthSubagentAnswer}). The child cannot
 * be told to run one call again, so its answer is a note and the child's model calls the tool again itself.
 */
import { randomUUID } from 'node:crypto';
import type { SmartState as AgentSdkSmartState } from '@cognipeer/agent-sdk';
import type { IAgentMcpOAuthRequest, IAgentPendingAction, IAgentPendingActionResolution, IMcpServer } from '@/lib/database';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { isPersonalAccountRequiredError } from '@/enterprise/personal-accounts';
import { isMcpOAuthRequiredError, mcpOAuthRequiredOfMessage } from '@/lib/services/mcp/errors';
import { mcpOAuthCanAsk } from '@/lib/services/mcp/oauth/owner';
import { openToolCallCount } from './agentClientTools';

/** What a pending entry of the SDK state carries while the agent waits for the sign-in. */
export interface McpOAuthPendingMeta extends IAgentMcpOAuthRequest {
    /** The tool the model called (its exposed name). */
    toolName: string;
    /** The person whose own account it waits for. */
    userId: string;
}

/** The model's tool result when the person did not connect. */
export const MCP_OAUTH_NOT_CONNECTED_MESSAGE = 'The person did not connect their account to this MCP server, so the tool did not run.';
export const MCP_OAUTH_TIMED_OUT_MESSAGE = 'The person did not connect their account to this MCP server in time, so the tool did not run.';

/**
 * The request for the person, when this failed call should pause the turn for a sign-in: an `auth_required` for the
 * person's own connection that a sign-in fixes, and a person in front of the screen. Null otherwise (the error then
 * reaches the model as it is).
 */
export function mcpOAuthPauseRequestOf(
    error: unknown,
    server: Pick<IMcpServer, '_id' | 'key' | 'name'>,
    identity: ConsoleIdentityCaller | undefined,
): (IAgentMcpOAuthRequest & { userId: string }) | null {
    if (!mcpOAuthCanAsk(identity) || !server._id) return null;
    const detail = isMcpOAuthRequiredError(error)
        ? error.detail
        // A call that ran on another node comes back as its message.
        : error instanceof Error ? mcpOAuthRequiredOfMessage(error.message) : null;
    if (!detail || detail.ownerType !== 'user') return null;
    if (detail.reason !== 'not_connected' && detail.reason !== 'needs_reauth') return null;
    return {
        serverId: String(server._id),
        serverKey: server.key,
        serverName: server.name,
        reason: detail.reason,
        userId: identity!.userId!,
    };
}

/**
 * The same request for a tool whose account is each person's own in another module (a personal connector,
 * `@/enterprise/personal-accounts`): the card names the account's own id, which "My connections" connects like a
 * server's. Null when this error is not such a refusal or nobody can be asked.
 */
export function personalAccountPauseRequestOf(
    error: unknown,
    identity: ConsoleIdentityCaller | undefined,
): (IAgentMcpOAuthRequest & { userId: string }) | null {
    if (!mcpOAuthCanAsk(identity) || !isPersonalAccountRequiredError(error)) return null;
    const { id, key, name, reason } = error.detail;
    return { serverId: id, serverKey: key, serverName: name, reason, userId: identity!.userId! };
}

/** The handle the SDK fills on a tool that can pause (`_stateRef`). */
export type McpOAuthStateRef = Record<string, unknown>;

/** Records the pending entry and returns what tells the SDK to stop and wait (see the module note). */
export function pauseForMcpOAuth(
    stateRef: McpOAuthStateRef,
    request: IAgentMcpOAuthRequest & { userId: string },
    call: { toolName: string; toolCallId?: string },
): { __awaitingUserQuestion: true; id: string; toolCallId: string } {
    const ref = stateRef as {
        ctx?: Record<string, unknown>;
        pendingUserQuestions?: Array<Record<string, unknown>>;
        __currentToolCallId?: string;
    };
    if (!ref.ctx) ref.ctx = {};
    if (!ref.pendingUserQuestions) ref.pendingUserQuestions = [];
    const toolCallId = call.toolCallId || ref.__currentToolCallId || `mcp_oauth_${randomUUID().slice(0, 8)}`;
    const meta: McpOAuthPendingMeta = { ...request, toolName: call.toolName };
    const entry = {
        id: randomUUID().replace(/-/g, '').slice(0, 21),
        toolCallId,
        toolName: call.toolName,
        questions: [],
        status: 'pending',
        requestedAt: new Date().toISOString(),
        metadata: { mcpOAuth: meta },
    };
    ref.pendingUserQuestions.push(entry);
    ref.ctx.__awaitingUserQuestion = { id: entry.id, toolCallId, requestedAt: entry.requestedAt };
    ref.ctx.__resumeStage = 'tools';
    return { __awaitingUserQuestion: true, id: entry.id, toolCallId };
}

/** Is this SDK pending entry a tool call waiting for the person's sign-in? */
export function mcpOAuthPendingMeta(entry: { metadata?: Record<string, unknown> } | undefined | null): McpOAuthPendingMeta | null {
    const meta = entry?.metadata?.mcpOAuth as Partial<McpOAuthPendingMeta> | undefined;
    if (!meta || typeof meta.serverId !== 'string' || typeof meta.toolName !== 'string' || typeof meta.userId !== 'string') return null;
    return {
        serverId: meta.serverId,
        serverKey: typeof meta.serverKey === 'string' ? meta.serverKey : '',
        serverName: typeof meta.serverName === 'string' ? meta.serverName : '',
        reason: meta.reason === 'needs_reauth' ? 'needs_reauth' : 'not_connected',
        toolName: meta.toolName,
        userId: meta.userId,
    };
}

/** What the card of an `mcp_oauth` action shows (its `args`), or null for another kind. */
export function mcpOAuthRequestOf(action: Pick<IAgentPendingAction, 'kind' | 'args'>): IAgentMcpOAuthRequest | null {
    if (action.kind !== 'mcp_oauth' || !action.args || typeof action.args !== 'object') return null;
    const args = action.args as Partial<IAgentMcpOAuthRequest>;
    if (typeof args.serverId !== 'string' || !args.serverId) return null;
    return {
        serverId: args.serverId,
        serverKey: typeof args.serverKey === 'string' ? args.serverKey : '',
        serverName: typeof args.serverName === 'string' ? args.serverName : '',
        reason: args.reason === 'needs_reauth' ? 'needs_reauth' : 'not_connected',
    };
}

/** The request body of an `mcp_oauth` answer: `{ connected: true }` or `{ cancelled: true }`. */
export function parseMcpOAuthAnswer(body: Record<string, unknown>): { ok: true; resolution: IAgentPendingActionResolution } | { ok: false; message: string } {
    if (body.connected !== undefined && typeof body.connected !== 'boolean') return { ok: false, message: '`connected` must be a boolean' };
    if (body.cancelled !== undefined && typeof body.cancelled !== 'boolean') return { ok: false, message: '`cancelled` must be a boolean' };
    if (body.connected === true && body.cancelled === true) return { ok: false, message: 'Send either `connected` or `cancelled`' };
    if (body.connected === true) return { ok: true, resolution: { connected: true } };
    if (body.cancelled === true) return { ok: true, resolution: { connected: false, cancelled: true } };
    return { ok: false, message: 'Send `{ "connected": true }` once the account is connected, or `{ "cancelled": true }`' };
}

/** Was this pending entry handed up from a sub-agent's run (the SDK marks it `metadata.__subagent`)? */
export function isSubagentPendingEntry(entry: { metadata?: Record<string, unknown> } | undefined | null): boolean {
    return Boolean(entry?.metadata?.__subagent);
}

/**
 * The answer of a sub-agent's MCP sign-in, as the SDK's user-question answer. The child run cannot be told to run
 * the call again (the SDK writes the answer as the call's result), so the result says what happened and the child's
 * model calls the tool again once the account is connected.
 */
export function mcpOAuthSubagentAnswer(
    meta: Pick<McpOAuthPendingMeta, 'toolName' | 'serverName'>,
    resolution: IAgentPendingActionResolution,
): { cancelled: boolean; notes: string } {
    if (resolution.connected === true) {
        return {
            cancelled: false,
            notes: `The person connected their account to the MCP server "${meta.serverName}". Call the tool "${meta.toolName}" again with the same arguments.`,
        };
    }
    return { cancelled: true, notes: resolution.timedOut ? MCP_OAUTH_TIMED_OUT_MESSAGE : MCP_OAUTH_NOT_CONNECTED_MESSAGE };
}

export interface McpOAuthResolutionInput {
    /** The SDK's own id of the pending entry. */
    sdkId: string;
    resolution: IAgentPendingActionResolution;
    answeredBy?: string;
}

/**
 * Applies the answer to the paused SDK state. Connected: the entry is taken off and the tool call stays open, so the
 * tools node runs it again (an approval it had still holds). Not connected: the call gets its error result and its
 * step in the tool history, like any failed call.
 */
export function resolveMcpOAuthState(state: AgentSdkSmartState, answer: McpOAuthResolutionInput): AgentSdkSmartState {
    const pending = (state.pendingUserQuestions ?? []).map((entry) => ({ ...entry }));
    const index = pending.findIndex((entry) => entry.id === answer.sdkId);
    if (index === -1) throw new Error(`Pending MCP sign-in not found for id: ${answer.sdkId}`);
    const entry = pending[index];
    const meta = mcpOAuthPendingMeta(entry as { metadata?: Record<string, unknown> });
    if (!meta) throw new Error(`Pending entry ${answer.sdkId} is not an MCP sign-in`);
    if (entry.status !== 'pending') throw new Error(`MCP sign-in ${entry.id} already resolved (status: ${entry.status}).`);

    const ctx = { ...(state.ctx ?? {}) } as Record<string, unknown>;
    delete ctx.__awaitingUserQuestion;
    ctx.__userQuestionResolved = { id: entry.id, status: 'answered' };

    if (answer.resolution.connected === true) {
        // Taken off (not kept as answered): a call that pauses again records a new entry for the same call id.
        pending.splice(index, 1);
        ctx.__resumeStage = 'tools';
        return { ...state, pendingUserQuestions: pending, ctx: ctx as typeof state.ctx };
    }

    pending[index] = {
        ...entry,
        status: 'answered',
        answeredAt: new Date().toISOString(),
        ...(answer.answeredBy ? { answeredBy: answer.answeredBy } : {}),
    };
    const content = `Error executing tool: ${answer.resolution.timedOut ? MCP_OAUTH_TIMED_OUT_MESSAGE : MCP_OAUTH_NOT_CONNECTED_MESSAGE}`;
    const messages = [
        ...(state.messages ?? []),
        { role: 'tool', name: meta.toolName, tool_call_id: entry.toolCallId, content },
    ];
    const toolHistory = [
        ...(state.toolHistory ?? []),
        {
            executionId: randomUUID().replace(/-/g, '').slice(0, 21),
            toolName: meta.toolName,
            args: {},
            output: content,
            rawOutput: null,
            timestamp: new Date().toISOString(),
            tool_call_id: entry.toolCallId,
            summarized: false,
            retentionPolicy: 'keep_full',
            status: 'error',
        },
    ] as typeof state.toolHistory;
    // Calls of the same assistant message that never got to run still need the tools node.
    if (openToolCallCount(messages)) ctx.__resumeStage = 'tools';
    else delete ctx.__resumeStage;
    return {
        ...state,
        pendingUserQuestions: pending,
        messages: messages as typeof state.messages,
        toolHistory,
        toolCallCount: (state.toolCallCount ?? 0) + 1,
        ctx: ctx as typeof state.ctx,
    };
}
