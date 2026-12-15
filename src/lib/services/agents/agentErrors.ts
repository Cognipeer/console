/**
 * What a failed agent run tells its caller.
 *
 * Every channel used to answer a failed run the same way — `500 Internal
 * server error` on the client API, a bare string on the session stream — so a
 * wrong provider API key, a deleted model and a real bug were
 * indistinguishable, and the operator had nothing to act on. This maps a run
 * failure to a status and an error body that say which of those it was.
 *
 * Provider failures reuse the gateway's own classifier (`normalizeInferenceError`,
 * which also redacts keys from provider messages), with one change: a provider
 * that rejects ITS credentials is a 502, not a 401. The caller authenticated
 * fine; a 401 would tell them to fix their own token.
 */

import { MODEL_PARAMETER_UNSUPPORTED_CODE, normalizeInferenceError } from '@/lib/services/models/openaiErrors';
import { AgentRunConflictError } from '@/lib/database/provider/errors';
import { ServiceDisabledError } from '@/lib/services/availability/serviceAvailability';
import { formatUsd } from '@/lib/utils/formatUsd';
import { isPlanLimitError } from '@/lib/limits/errors';

export const AGENT_QUOTA_EXCEEDED_CODE = 'agent_quota_exceeded';

/**
 * A caller is over an agent-run limit (quota domain `agent`, see agentQuota.ts).
 * `classifyAgentRunError` answers it like every other quota refusal: HTTP 429
 * with an error of type `rate_limit_error` — here with the code
 * `agent_quota_exceeded`.
 */
export class AgentQuotaExceededError extends Error {
    readonly code = AGENT_QUOTA_EXCEEDED_CODE;

    constructor(message: string) {
        super(message);
        this.name = 'AgentQuotaExceededError';
    }
}

/**
 * Logs a failed agent run at the level it deserves. A refusal by a usage limit is
 * policy working as configured — and repeats on every request for as long as a
 * person stays over it — so it is an info line without a stack; anything else
 * is an error.
 */
export function logAgentRunFailure(
    logger: {
        info: (message: string, meta?: Record<string, unknown>) => unknown;
        error: (message: string, meta?: Record<string, unknown>) => unknown;
    },
    message: string,
    error: unknown,
): void {
    if (error instanceof AgentQuotaExceededError) {
        logger.info(`${message}: usage limit reached`, { code: error.code, reason: error.message });
        return;
    }
    logger.error(message, { error });
}

export interface AgentRunErrorBody {
    message: string;
    /**
     * `agent_config_error` — the agent itself is misconfigured (no model, a
     *   model that no longer exists, …): fix the agent.
     * `provider_authentication_error` / `provider_permission_error` — the
     *   model provider rejected the credentials stored for it: fix the provider.
     * `rate_limit_error`, `server_error`, `invalid_request_error`, … — as the
     *   gateway reports them.
     */
    type: string;
    code?: string | null;
    /** `model_parameter_unsupported`: the request setting the model refused. */
    param?: string;
    /** `pending_action` only: the approvals / questions the session is waiting on. */
    pendingActionIds?: string[];
    /** `budget_reached` only: what the session has spent and what its budget is (USD). */
    spentUsd?: number;
    maxCostUsd?: number;
    /** `timeout` only: tool calls already in flight may have had effects; not retried. */
    side_effects_possible?: boolean;
    retryable?: boolean;
}

/**
 * A new message arrived while the conversation waits on an approval or a
 * question and the agent's policy (`onUserMessageWhilePending: 'reject'`) is to
 * refuse it. Answered 409 `{ error: { type: 'pending_action', pendingActionIds } }`.
 */
export class AgentPendingActionError extends Error {
    readonly status = 409;
    readonly pendingActionIds: string[];

    constructor(pendingActionIds: string[]) {
        super('This session is waiting for an approval or an answer. Resolve it before sending a new message.');
        this.name = 'AgentPendingActionError';
        this.pendingActionIds = pendingActionIds;
    }
}

/**
 * The session has used up its own spend budget (`conversation.budget`), so the
 * model is not called. Answered 402 `{ error: { type: 'budget_reached', spentUsd, maxCostUsd } }`.
 */
export class AgentBudgetReachedError extends Error {
    readonly status = 402;
    readonly spentUsd: number;
    readonly maxCostUsd: number;

    constructor(spentUsd: number, maxCostUsd: number) {
        super(`This session has reached its budget ($${formatUsd(spentUsd)} of $${formatUsd(maxCostUsd)}). Raise or remove the budget to go on.`);
        this.name = 'AgentBudgetReachedError';
        this.spentUsd = spentUsd;
        this.maxCostUsd = maxCostUsd;
    }
}

/**
 * A refused upload or attachment: too large, too many, a type the agent does not
 * take, a file that is not part of the session, or attachments switched off.
 * `status` is the HTTP answer; `code` says which rule (`file_too_large`,
 * `too_many_files`, `unsupported_file_type`, `attachment_not_found`,
 * `attachments_disabled`, `quota_exceeded`).
 */
export class AgentAttachmentError extends Error {
    readonly status: number;
    readonly code: string;

    constructor(status: number, code: string, message: string) {
        super(message);
        this.name = 'AgentAttachmentError';
        this.status = status;
        this.code = code;
    }
}

/**
 * A run that hit its wall-clock ceiling (`maxDurationMs`) while the caller was
 * still receiving it (a stream has no wait window to detach at). The run row
 * is already failed as `max_duration_exceeded`.
 */
export class AgentRunTimeoutError extends Error {
    readonly status = 504;
    readonly code = 'agent_run_max_duration_exceeded';

    constructor(message = 'The agent run exceeded its maximum duration and was stopped. Side effects from tool calls already in flight may have occurred.') {
        super(message);
        this.name = 'AgentRunTimeoutError';
    }
}

/**
 * An inline run whose row was ended elsewhere while the caller was still
 * waiting on it: the shutdown drain (`interrupted`), the reconciler
 * (`worker_lost`), or a cancel. The caller gets the row's outcome, never the
 * partial answer the turn had produced (it was not stored).
 */
export class AgentRunInterruptedError extends Error {
    readonly status = 503;
    readonly code = 'agent_run_interrupted';
    /** The row's `errorReason` (`interrupted`, `worker_lost`, `canceled_by_caller`, …). */
    readonly reason: string;

    constructor(reason: string, message?: string | null) {
        super(message || 'The agent run was stopped before it finished. It was not completed; retry it.');
        this.name = 'AgentRunInterruptedError';
        this.reason = reason;
    }
}

/**
 * The tenant's daily / monthly spend limit is used up, so the turn does not
 * start. Answered 429 in the gateway's own error shape (`rate_limit_error`).
 */
export class AgentSpendLimitError extends Error {
    readonly status = 429;

    constructor(reason: string) {
        super(reason);
        this.name = 'AgentSpendLimitError';
    }
}

export interface ClassifiedAgentRunError {
    status: number;
    error: AgentRunErrorBody;
}

/** Errors the agent runtime throws itself about its own configuration. */
const CONFIG_ERRORS: Array<{ pattern: RegExp; status: number; code: string }> = [
    { pattern: /^Agent has no model configured/, status: 409, code: 'agent_model_missing' },
    { pattern: /^Model ".*" not found/, status: 409, code: 'agent_model_not_found' },
    { pattern: /^Session budget cannot be enforced/, status: 409, code: 'session_budget_unenforceable' },
    { pattern: /^Configured model is not compatible with chat/, status: 409, code: 'agent_model_incompatible' },
    { pattern: /^Provider runtime does not support chat model creation/, status: 409, code: 'agent_provider_unsupported' },
    { pattern: /^Provider ".*" (not found|is not available)/i, status: 409, code: 'agent_provider_not_found' },
    // agentRuntimeConfig.ts ModelWindowTooSmallError.
    { pattern: /^The model's context window \(\d+ tokens\) is too small for this agent/, status: 409, code: 'agent_model_window_too_small' },
];

const NOT_FOUND_ERRORS = [
    /^Agent ".*" not found/,
    /^Conversation ".*" not found/,
    /^Session ".*" not found/,
    /^Version \d+ not found/,
];

/**
 * Tags an error thrown by a run with the model it was running, so the message
 * can name what to fix. Returns the same error object.
 */
export function annotateAgentRunError<E>(error: E, context: { modelKey?: string; providerKey?: string }): E {
    if (error && typeof error === 'object') {
        const target = error as Record<string, unknown>;
        if (context.modelKey && target.agentModelKey === undefined) target.agentModelKey = context.modelKey;
        if (context.providerKey && target.agentProviderKey === undefined) target.agentProviderKey = context.providerKey;
    }
    return error;
}

/** What a client reads of a run that failed on the platform's or the model provider's side: the detail stays in the log and the run trace. */
export const GENERIC_RUN_FAILURE_MESSAGE = 'The agent run failed. See the run trace for details.';

/**
 * The message a client reads for a failed run - the one the run row records, so every surface that reports the
 * run says the same. A failure the caller can act on keeps its message (a usage limit, a prompt that does not fit
 * the model, a pending approval). An internal one - the provider's own fault, whose text can carry its endpoint,
 * a deployment name or a request id, or a bug - is the generic line. A run the platform itself ended (the time
 * limit, a hand-over on shutdown) says so in words of its own and keeps them.
 */
export function publicRunFailureMessage(
    error: unknown,
    classified: ClassifiedAgentRunError = classifyAgentRunError(error),
): string {
    if (error instanceof AgentRunTimeoutError || error instanceof AgentRunInterruptedError) return classified.error.message;
    // A retryable refusal with a message written for the caller (the access engine could not decide): say it.
    if (classified.error.code === 'authorization_unavailable') return classified.error.message;
    const internal = classified.error.type === 'api_error' || classified.error.type === 'server_error' || classified.status >= 500;
    return internal ? GENERIC_RUN_FAILURE_MESSAGE : classified.error.message;
}

/** The `errorReason` a failed run is recorded with: a guardrail refusal is its own reason, anything else `agent_error`. */
export function runFailureReason(error: unknown): 'agent_error' | 'guardrail_block' {
    return error instanceof Error && error.name === 'AgentGuardrailBlockedError' ? 'guardrail_block' : 'agent_error';
}

export function classifyAgentRunError(
    error: unknown,
    options?: {
        /**
         * Keep the message of an unrecognized failure. For the dashboard,
         * where the reader is the operator debugging the agent; the client
         * API keeps it in the server log instead.
         */
        exposeInternal?: boolean;
    },
): ClassifiedAgentRunError {
    const message = error instanceof Error ? error.message : String(error ?? '');

    // The caller is over a quota policy: the same answer the model, vector and
    // file endpoints give (429, `rate_limit_error`), so a client handles one shape.
    if (error instanceof AgentQuotaExceededError) {
        return {
            status: 429,
            error: { message: error.message, type: 'rate_limit_error', code: error.code },
        };
    }

    // A plan limit (no free agent session after the wait): the code is the contract.
    if (isPlanLimitError(error)) {
        return {
            status: error.status,
            error: { message: error.message, type: error.type, code: error.code },
        };
    }

    if (error instanceof AgentPendingActionError) {
        return {
            status: 409,
            error: {
                message: error.message,
                type: 'pending_action',
                code: 'pending_action',
                pendingActionIds: error.pendingActionIds,
            },
        };
    }

    if (error instanceof AgentRunTimeoutError) {
        return {
            status: 504,
            error: { message: error.message, type: 'timeout', code: error.code, side_effects_possible: true, retryable: false },
        };
    }

    if (error instanceof AgentRunInterruptedError) {
        return {
            status: 503,
            error: { message: error.message, type: 'server_error', code: error.code, side_effects_possible: true, retryable: true },
        };
    }

    if (error instanceof AgentAttachmentError) {
        return {
            status: error.status,
            error: { message: error.message, type: error.status === 429 ? 'rate_limit_error' : 'invalid_request_error', code: error.code },
        };
    }

    if (error instanceof AgentBudgetReachedError) {
        return {
            status: 402,
            error: {
                message: error.message,
                type: 'budget_reached',
                code: 'budget_reached',
                spentUsd: error.spentUsd,
                maxCostUsd: error.maxCostUsd,
            },
        };
    }

    // Same shape the inference path answers a refused budget with.
    if (error instanceof AgentSpendLimitError) {
        return { status: 429, error: { message: error.message, type: 'rate_limit_error', code: 'spend_limit_exceeded' } };
    }

    // A service the run needs is switched off (environment or license): the refusal every route answers with,
    // not a provider's permission error.
    if (error instanceof ServiceDisabledError) {
        return { status: error.status, error: { message: error.message, type: 'permission_error', code: error.code } };
    }

    // Another turn (sync or background) already holds this conversation.
    if (error instanceof AgentRunConflictError) {
        return {
            status: 409,
            error: {
                message: 'An active run (queued or running) already exists for this conversation.',
                type: 'agent_run_conflict',
                code: 'agent_run_conflict',
            },
        };
    }

    for (const entry of CONFIG_ERRORS) {
        if (entry.pattern.test(message)) {
            return { status: entry.status, error: { message, type: 'agent_config_error', code: entry.code } };
        }
    }
    if (NOT_FOUND_ERRORS.some((pattern) => pattern.test(message))) {
        return { status: 404, error: { message, type: 'not_found_error', code: 'not_found' } };
    }

    const normalized = normalizeInferenceError(error);
    const context = (error && typeof error === 'object' ? error : {}) as { agentModelKey?: unknown; agentProviderKey?: unknown };
    const where = [
        typeof context.agentModelKey === 'string' ? `model "${context.agentModelKey}"` : undefined,
        typeof context.agentProviderKey === 'string' ? `provider "${context.agentProviderKey}"` : undefined,
    ].filter(Boolean).join(', ');

    if (normalized.error.type === 'authentication_error') {
        return {
            status: 502,
            error: {
                message: `The model provider rejected its credentials${where ? ` (${where})` : ''}. `
                    + 'Check the API key configured on the provider.',
                type: 'provider_authentication_error',
                code: normalized.error.code ?? 'invalid_api_key',
            },
        };
    }
    if (normalized.error.type === 'permission_error') {
        return {
            status: 502,
            error: {
                message: `The model provider refused the request${where ? ` (${where})` : ''}: ${normalized.error.message}`,
                type: 'provider_permission_error',
                code: normalized.error.code ?? 'permission_denied',
            },
        };
    }
    if (normalized.status === 500 && normalized.error.code === 'inference_error') {
        // Unrecognized: an internal fault, not something the caller can fix.
        // Its message may describe internals, so it stays in the server log —
        // unless the reader is the operator (redacted either way).
        return {
            status: 500,
            error: {
                message: options?.exposeInternal && normalized.error.message ? normalized.error.message : 'The agent run failed.',
                type: 'server_error',
                code: 'agent_run_failed',
            },
        };
    }
    return {
        status: normalized.status,
        error: {
            // A model refusing a request setting is the agent's configuration to fix: say which model.
            message: where && (normalized.status >= 500 || normalized.error.code === MODEL_PARAMETER_UNSUPPORTED_CODE)
                ? `${normalized.error.message} (${where})`
                : normalized.error.message,
            type: normalized.error.type,
            code: normalized.error.code ?? null,
            ...(normalized.error.param ? { param: normalized.error.param } : {}),
        },
    };
}
