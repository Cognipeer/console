/**
 * What an agent carries from one turn of a conversation to the next, and what
 * a turn reports about how it ended.
 *
 * ── Why the state is persisted ──────────────────────────────────────────────
 * The conversation record keeps the transcript people read: user and assistant
 * TEXT. Every turn used to rebuild the agent's state from that text alone, so
 * the next turn started without
 *  - the tool calls and results already made (the agent queried the same logs
 *    again, or answered "I have no data" about what it had just read),
 *  - the context summaries it had built, and the standing instructions those
 *    summaries carry (`summary_only` then had nothing to stand in for the
 *    past), and
 *  - its plan.
 * The runtime state a turn ends in is stored beside the conversation
 * (`IAgentConversationState`) and restored at the start of the next turn.
 *
 * ── Why a turn reports its stop reason ──────────────────────────────────────
 * When a budget (`maxWallClockMs`, `maxTotalOutputTokens`, `maxCostUsd`) or a
 * cancellation ends a run, agent-sdk stops the loop without a final answer —
 * the caller got an empty message and no hint why. `describeTurnOutcome`
 * reads the SDK's own markers and returns the reason, plus the last text the
 * agent did produce. It never makes another model call: it reports only what
 * the run already has.
 */

import { promisify } from 'node:util';
import { thinCanvasHistoryEntry, thinCanvasMessages } from '@/enterprise/canvas';
import {
    brotliCompress,
    brotliCompressSync,
    brotliDecompress,
    brotliDecompressSync,
    constants as zlibConstants,
    type BrotliOptions,
} from 'node:zlib';

import {
    isOutputLimitNoticeMessage,
    isOutputLimitNoticeStop,
    outputLimitStopDetail,
    type OutputLimitReport,
} from './outputLimitNotice';
import { clientToolMeta } from './agentClientTools';
import type {
    AgentInvokeResult as AgentSdkInvokeResult,
    CostEstimator,
    Message as AgentSdkMessage,
    SmartState as AgentSdkSmartState,
    SummarizationEvent as AgentSdkSummarizationEvent,
} from '@cognipeer/agent-sdk';

import { DEFAULT_AGENT_STATE_MAX_BYTES, getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import type {
    DatabaseProvider,
    IAgentConversation,
    IAgentMessageAttachment,
    IAgentTurnCompaction,
    IModelPricing,
} from '@/lib/database';

import { sdkContextWindow, type SdkContextWindowOptions } from './sdkContextWindow';
import {
    rebuildUserTurn,
    recentImageAttachments,
    referencedImageIds,
    withEarlierImages,
    type ContentPart,
} from './sessionAttachmentText';

const logger = createLogger('agent-turn-state');

const brotliCompressAsync = promisify(brotliCompress) as (buf: Buffer, options: BrotliOptions) => Promise<Buffer>;
const brotliDecompressAsync = promisify(brotliDecompress) as (buf: Buffer) => Promise<Buffer>;

// ── Persistence ─────────────────────────────────────────────────────────────

/**
 * Default upper bound for a stored state AS STORED (see `encodeStoredState`).
 * Cosmos DB for MongoDB (RU) caps a document at 2 MB; staying well under it
 * leaves room for the envelope and for UTF-8 multi-byte text measured as
 * characters. `AGENT_STATE_MAX_BYTES` raises it where the database allows
 * (MongoDB, Cosmos vCore: 16 MB) — see `maxStateBytes`.
 */
export const MAX_STATE_BYTES = DEFAULT_AGENT_STATE_MAX_BYTES;

/** The cap in force for this deployment (`AGENT_STATE_MAX_BYTES`, `MAX_STATE_BYTES` unless set). */
export function maxStateBytes(): number {
    return getConfig().agent.stateMaxBytes;
}

/** Tool payloads above this are cut when a state has to shrink to fit. */
const TRIMMED_TOOL_TEXT_CHARS = 8_000;

/** Marks a stored state that is Brotli-compressed and base64-encoded. */
const STORED_STATE_PREFIX = 'br64:';

/**
 * What goes in the document: the JSON Brotli-compressed and base64-encoded
 * behind a prefix a reader recognises. Transcripts and tool outputs compress
 * 5–8×, so the document cap holds several MB of state instead of 1.5 — a
 * long run's pause (which stores the state twice) used to find no room left.
 * Quality 5 keeps a 1.5 MB state under ~50 ms. A row written before this
 * holds plain JSON and still reads back (`decodeStoredState`).
 */
export function encodeStoredState(json: string): string {
    const compressed = brotliCompressSync(Buffer.from(json, 'utf8'), brotliOptions(json));
    return `${STORED_STATE_PREFIX}${compressed.toString('base64')}`;
}

function brotliOptions(json: string): BrotliOptions {
    return {
        params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 5,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: Buffer.byteLength(json, 'utf8'),
        },
    };
}

/**
 * `encodeStoredState` on the libuv threadpool: the same bytes and prefix, but
 * the compression of a long conversation does not block the event loop (and
 * every other in-flight stream with it). Use it wherever the caller can wait.
 */
export async function encodeStoredStateAsync(json: string): Promise<string> {
    const compressed = await brotliCompressAsync(Buffer.from(json, 'utf8'), brotliOptions(json));
    return `${STORED_STATE_PREFIX}${compressed.toString('base64')}`;
}

/** The JSON of a stored state, whether it was stored compressed or (older rows) as plain text. */
export function decodeStoredState(stored: string): string {
    if (!stored.startsWith(STORED_STATE_PREFIX)) return stored;
    return brotliDecompressSync(Buffer.from(stored.slice(STORED_STATE_PREFIX.length), 'base64')).toString('utf8');
}

/** `decodeStoredState` on the libuv threadpool. */
export async function decodeStoredStateAsync(stored: string): Promise<string> {
    if (!stored.startsWith(STORED_STATE_PREFIX)) return stored;
    const buffer = await brotliDecompressAsync(Buffer.from(stored.slice(STORED_STATE_PREFIX.length), 'base64'));
    return buffer.toString('utf8');
}

/**
 * The state fields that describe the conversation. Everything else on
 * `SmartState` is per-run: `ctx` holds live handles and one-run verdicts
 * (a budget breach, a pause, a guardrail block) that must not leak into the
 * next turn, and `usage` accumulates — carried over, it would bill every turn
 * for all the turns before it.
 */
export const CARRIED_FIELDS = [
    'messages',
    'toolHistory',
    'toolHistoryArchived',
    'summaries',
    'summaryRecords',
    'plan',
    'planVersion',
] as const;

export type CarriedState = Partial<Pick<AgentSdkSmartState, (typeof CARRIED_FIELDS)[number]>>;

type LooseMessage = Record<string, unknown> & {
    role?: string;
    content?: unknown;
    tool_calls?: Array<Record<string, unknown>>;
    tool_call_id?: string;
};

/** Plain text of a message's content, whether a string or an array of parts. */
function chunkText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) return '';
    return content
        .map((part) => {
            if (typeof part === 'string') return part;
            if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
                return (part as { text: string }).text;
            }
            return '';
        })
        .join('');
}

function roleOf(message: LooseMessage): string | undefined {
    if (typeof message.role === 'string') return message.role;
    const typeFn = (message as { _getType?: () => string; getType?: () => string });
    const type = typeFn.getType?.() ?? typeFn._getType?.();
    if (type === 'ai') return 'assistant';
    if (type === 'human') return 'user';
    return type;
}

/**
 * A message the SDK can take back as input, and nothing else.
 *
 * A model reply reaches the state as a spread LangChain message: it carries
 * `lc_kwargs` (a second copy of the whole message), `response_metadata`, usage
 * blocks and `lc_serializable`. Those are dead weight in storage, and the
 * `lc_*` markers make LangChain treat the restored plain object as a class
 * instance it is not.
 */
export function toPlainMessage(message: unknown): AgentSdkMessage | null {
    if (!message || typeof message !== 'object') return null;
    const source = message as LooseMessage;
    const role = roleOf(source);
    if (!role) return null;
    const plain: Record<string, unknown> = { role, content: source.content ?? '' };
    if (typeof source.name === 'string') plain.name = source.name;
    if (Array.isArray(source.tool_calls) && source.tool_calls.length > 0) plain.tool_calls = source.tool_calls;
    if (typeof source.tool_call_id === 'string') plain.tool_call_id = source.tool_call_id;
    if (source.additional_kwargs && typeof source.additional_kwargs === 'object') {
        plain.additional_kwargs = source.additional_kwargs;
    }
    if (source.reasoning !== undefined) plain.reasoning = source.reasoning;
    return plain as unknown as AgentSdkMessage;
}

function toolCallIdOf(call: Record<string, unknown>): string | undefined {
    return typeof call.id === 'string' ? call.id : undefined;
}

/**
 * Makes the carried transcript a valid provider request again.
 *
 * A run that stopped mid-tool (a budget breach between the call and its
 * result, a pause) leaves an assistant turn whose `tool_calls` have no
 * results. Every provider rejects that on the next request, which would turn
 * one cut-short turn into a conversation that can never answer again. The
 * unanswered calls are dropped (and the assistant turn with them if nothing
 * else is left of it); a tool result whose call is gone is dropped too.
 */
export function repairToolAdjacency(messages: AgentSdkMessage[]): AgentSdkMessage[] {
    const answered = new Set<string>();
    for (const message of messages as LooseMessage[]) {
        if (message.role === 'tool' && typeof message.tool_call_id === 'string') answered.add(message.tool_call_id);
    }
    const issued = new Set<string>();
    const out: AgentSdkMessage[] = [];
    for (const message of messages as LooseMessage[]) {
        if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            const kept = message.tool_calls.filter((call) => {
                const id = toolCallIdOf(call);
                return id !== undefined && answered.has(id);
            });
            for (const call of kept) issued.add(toolCallIdOf(call)!);
            if (kept.length === message.tool_calls.length) {
                out.push(message as unknown as AgentSdkMessage);
                continue;
            }
            // The provider's raw copy of the calls rides along in
            // `additional_kwargs`, and LangChain falls back to it when
            // `tool_calls` is absent — it must not resurrect a dropped call.
            const kwargs = message.additional_kwargs && typeof message.additional_kwargs === 'object'
                ? { ...(message.additional_kwargs as Record<string, unknown>) }
                : undefined;
            if (kwargs) delete kwargs.tool_calls;
            const repaired: LooseMessage = { ...message, ...(kwargs ? { additional_kwargs: kwargs } : {}) };
            if (kept.length > 0) {
                out.push({ ...repaired, tool_calls: kept } as unknown as AgentSdkMessage);
            } else if (typeof message.content === 'string' && message.content.trim()) {
                delete repaired.tool_calls;
                out.push(repaired as unknown as AgentSdkMessage);
            }
            continue;
        }
        if (message.role === 'tool') {
            if (typeof message.tool_call_id === 'string' && issued.has(message.tool_call_id)) {
                out.push(message as unknown as AgentSdkMessage);
            }
            continue;
        }
        out.push(message as unknown as AgentSdkMessage);
    }
    return out;
}

function pickCarried(state: AgentSdkSmartState | undefined): CarriedState {
    const carried: CarriedState = {};
    if (!state) return carried;
    for (const field of CARRIED_FIELDS) {
        const value = (state as Record<string, unknown>)[field];
        if (value !== undefined) (carried as Record<string, unknown>)[field] = value;
    }
    const messages = Array.isArray(carried.messages) ? carried.messages : [];
    carried.messages = repairToolAdjacency(
        // A canvas's text lives in the canvas: a stored canvas call and a stored canvas_read answer keep a
        // placeholder (canvas/transcript.ts).
        thinCanvasMessages(
            messages
                .map(toPlainMessage)
                .filter((message): message is AgentSdkMessage => message !== null)
                // The system prompt is rebuilt from the CURRENT config every turn;
                // a stored one would pin the prompt the conversation started with.
                .filter((message) => message.role !== 'system')
                // A limit notice is the console's words, not the model's: the next turn must not see it.
                .filter((message) => !isOutputLimitNoticeMessage(message)),
        ),
    );
    for (const field of ['toolHistory', 'toolHistoryArchived'] as const) {
        const entries = carried[field];
        if (Array.isArray(entries)) (carried as Record<string, unknown>)[field] = entries.map(thinCanvasHistoryEntry);
    }
    return carried;
}

function truncateText(value: unknown, limit: number): unknown {
    if (typeof value !== 'string' && (value === null || typeof value !== 'object')) return value;
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return text.length > limit ? `${text.slice(0, limit)}… [truncated for storage]` : value;
}

/**
 * Drops a tool entry's `rawOutput` when it is the same as its `output`. The SDK
 * reads `rawOutput ?? output`, so nothing is lost — and a long run's history
 * was carrying every tool result twice, the largest share of a stored state
 * (a 12-minute sandbox run: 1.0 MB of a 1.4 MB state). A `rawOutput` that
 * differs (the model saw a reduced `output`) is kept.
 */
function dropDuplicateRawOutput(carried: CarriedState): CarriedState {
    const out: CarriedState = { ...carried };
    for (const key of ['toolHistory', 'toolHistoryArchived'] as const) {
        const entries: unknown = out[key];
        if (!Array.isArray(entries)) continue;
        (out as Record<string, unknown>)[key] = entries.map((entry) => {
            if (!entry || typeof entry !== 'object' || !('rawOutput' in entry)) return entry;
            const { rawOutput, output } = entry as { rawOutput?: unknown; output?: unknown };
            if (rawOutput === undefined || rawOutput === null) return entry;
            const same = rawOutput === output
                || (typeof rawOutput === 'object' && typeof output === 'object' && JSON.stringify(rawOutput) === JSON.stringify(output));
            if (!same) return entry;
            const rest = { ...(entry as Record<string, unknown>) };
            delete rest.rawOutput;
            return rest;
        });
    }
    return out;
}

/**
 * The stored form of a state (see `encodeStoredState`), shrunk to fit
 * the cap (`maxStateBytes`) when it must, cheapest loss first:
 *  0. a `rawOutput` that only repeats `output` (lossless, always);
 *  1. the remaining `rawOutput` copies (the model worked from `output`);
 *  2. long tool outputs in the tool history;
 *  3. long tool results in the transcript itself.
 * Returns null when even that does not fit — the caller then stores nothing
 * and the next turn falls back to the text transcript.
 *
 * Images of attached files are not part of this: they are `session-file://`
 * references in the state, never inline bytes, so they cost a few dozen
 * characters each and cannot be what makes a state too large.
 */
export function serializeForStorage(carried: CarriedState): string | null {
    const cap = maxStateBytes();
    for (const json of storageCandidates(carried)) {
        const stored = encodeStoredState(json);
        if (stored.length <= cap) return stored;
    }
    return null;
}

/** `serializeForStorage` with the compression off the event loop. Same result. */
export async function serializeForStorageAsync(carried: CarriedState): Promise<string | null> {
    const cap = maxStateBytes();
    for (const json of storageCandidates(carried)) {
        const stored = await encodeStoredStateAsync(json);
        if (stored.length <= cap) return stored;
    }
    return null;
}

/**
 * The JSON a state is stored as, one candidate per shrink step and built only
 * when the step before it did not fit: the caller encodes each and keeps the
 * first that fits the cap. A step that changed nothing (no `rawOutput`, no
 * long output) yields no candidate: compressing the same JSON again could not
 * come out smaller.
 */
function* storageCandidates(carried: CarriedState): Generator<string> {
    const deduped = dropDuplicateRawOutput(carried);
    let last = JSON.stringify(deduped);
    yield last;

    const shrunk: CarriedState = { ...deduped };
    const eachToolEntry = (fn: (entry: Record<string, unknown>) => Record<string, unknown>) => {
        for (const key of ['toolHistory', 'toolHistoryArchived'] as const) {
            const entries: unknown = shrunk[key];
            if (!Array.isArray(entries)) continue;
            (shrunk as Record<string, unknown>)[key] = entries.map((entry) => entry && typeof entry === 'object'
                ? fn({ ...(entry as Record<string, unknown>) })
                : entry);
        }
    };
    /** The shrunk state's JSON, or undefined when the step left it as it was. */
    const changed = (): string | undefined => {
        const json = JSON.stringify(shrunk);
        if (json === last) return undefined;
        last = json;
        return json;
    };

    eachToolEntry((entry) => {
        delete entry.rawOutput;
        return entry;
    });
    const withoutRawOutput = changed();
    if (withoutRawOutput !== undefined) yield withoutRawOutput;

    eachToolEntry((entry) => ({ ...entry, output: truncateText(entry.output, TRIMMED_TOOL_TEXT_CHARS) }));
    const withShortOutputs = changed();
    if (withShortOutputs !== undefined) yield withShortOutputs;

    shrunk.messages = (shrunk.messages ?? []).map((message) => message.role === 'tool'
        ? { ...message, content: truncateText(message.content, TRIMMED_TOOL_TEXT_CHARS) as string }
        : message);
    const withShortResults = changed();
    if (withShortResults !== undefined) yield withShortResults;
}

type StateStore = Pick<DatabaseProvider, 'findAgentConversationState' | 'saveAgentConversationState' | 'deleteAgentConversationState'>;

/**
 * The state the conversation's last turn ended in, ready to take the next
 * user message. Null — use the text transcript — when there is none, when it
 * cannot be read, or when the transcript has moved on without it (see
 * `IAgentConversationState.messageCount`).
 */
export async function loadConversationState(
    db: StateStore,
    conversation: Pick<IAgentConversation, '_id' | 'messageCount'>,
): Promise<CarriedState | null> {
    const conversationId = String(conversation._id);
    try {
        const stored = await db.findAgentConversationState(conversationId);
        if (!stored) return null;
        if (stored.messageCount !== (conversation.messageCount ?? 0)) {
            logger.info('Stored agent state is behind the transcript; replaying the transcript instead', {
                conversationId,
                stateMessageCount: stored.messageCount,
                transcriptMessageCount: conversation.messageCount ?? 0,
            });
            return null;
        }
        const parsed = JSON.parse(await decodeStoredStateAsync(stored.snapshot)) as CarriedState;
        return pickCarried(parsed as AgentSdkSmartState);
    } catch (error) {
        logger.warn('Stored agent state could not be read; replaying the transcript instead', {
            conversationId,
            error: error instanceof Error ? error.message : String(error),
        });
        return null;
    }
}

/**
 * The normal (repaired) snapshot `saveConversationState` stores for a state,
 * or null when it is too large even trimmed. Exposed so a pause can budget
 * its own copy against it: both live in one document.
 */
export function serializeCarriedState(state: AgentSdkSmartState | undefined): string | null {
    return state ? serializeForStorage(pickCarried(state)) : null;
}

/** `serializeCarriedState` with the compression off the event loop; the pause path keeps the sync one. */
export async function serializeCarriedStateAsync(state: AgentSdkSmartState | undefined): Promise<string | null> {
    return state ? serializeForStorageAsync(pickCarried(state)) : null;
}

/**
 * Stores the state a turn ended in. Best-effort, like the transcript write it
 * follows: a failure here costs the next turn its memory of this one, not the
 * answer the caller already has.
 */
export async function saveConversationState(
    db: StateStore,
    input: {
        conversationId: string;
        tenantId: string;
        projectId: string;
        agentKey: string;
        state: AgentSdkSmartState | undefined;
        /** `conversation.messages.length` AFTER this turn was appended. */
        messageCount: number;
        /**
         * The full resumable state of a run that stopped for a person (see
         * `agentPendingActions.serializePausedState`). Absent clears one left
         * by an earlier pause — a finished turn never carries it forward.
         */
        pausedSnapshot?: string;
    },
): Promise<void> {
    try {
        if (!input.state) return;
        const snapshot = await serializeCarriedStateAsync(input.state);
        if (snapshot === null) {
            logger.warn('Agent state is too large to store even trimmed; the next turn replays the transcript', {
                conversationId: input.conversationId,
            });
            await db.deleteAgentConversationState(input.conversationId);
            return;
        }
        await db.saveAgentConversationState({
            conversationId: input.conversationId,
            tenantId: input.tenantId,
            projectId: input.projectId,
            agentKey: input.agentKey,
            snapshot,
            ...(input.pausedSnapshot ? { pausedSnapshot: input.pausedSnapshot } : {}),
            messageCount: input.messageCount,
            sizeBytes: snapshot.length,
        });
    } catch (error) {
        logger.error('Failed to store agent conversation state', {
            conversationId: input.conversationId,
            error: error instanceof Error ? error.message : String(error),
        });
    }
}

/**
 * The input state for a turn: the carried state (or the text transcript when
 * there is none) plus the new user message, with an optional system prompt in
 * front — the playground passes its prompt as a message, the live path as an
 * option.
 *
 * A transcript replay keeps the files the person attached: a user message that
 * has `attachments` is rebuilt with the same words the turn first carried them
 * in (`rebuildUserTurn`) — the documents named for the session file tools, the
 * images as references. And whichever way the history was built, the person's
 * last `carryRecentImages` image-bearing messages are shown again with the new
 * message when the model would no longer see them. "See" means the window the
 * SDK builds each request from (`sdkContextWindow`), not the saved list: the
 * SDK keeps the first user message and the latest turns, and a picture in an
 * older message is still in the list long after it stopped being sent.
 */
export function buildTurnInputState(input: {
    carried: CarriedState | null;
    transcript: Array<{ role: string; content: string; attachments?: IAgentMessageAttachment[]; stopReason?: string; stopDetail?: string }>;
    userMessage: string;
    /**
     * What the model is shown as the user turn when it is more than the text —
     * the text with attached files, or content parts with images. Absent = `userMessage`.
     */
    userContent?: string | unknown[];
    systemPrompt?: string;
    /** How earlier attachments are shown again. Absent = they are not (a stateless history). */
    attachments?: {
        supportsVision: boolean;
        /** `attachments.carryRecentImages`; 0 = never. */
        carryRecentImages: number;
        /** Files the session still holds; an image whose file is gone is not carried. Absent = all. */
        availableFileIds?: ReadonlySet<string>;
        /**
         * How the agent's context is windowed (`runtime.context`). An image counts as seen only when it
         * sits inside that window. Absent = the whole history is taken as seen.
         */
        window?: Pick<SdkContextWindowOptions, 'policy' | 'lastTurnsToKeep'>;
    };
}): AgentSdkSmartState {
    const replay = input.attachments;
    const history: AgentSdkMessage[] = input.carried?.messages
        ?? input.transcript
            // The turn that ended with a limit notice has no answer of the model's to replay.
            .filter((m) => !(m.role === 'assistant' && isOutputLimitNoticeStop(m.stopReason, m.stopDetail)))
            .map((m) => ({
                role: m.role,
                content: replay && m.role === 'user' && m.attachments?.length
                    ? rebuildUserTurn(m.content, m.attachments, { supportsVision: replay.supportsVision })
                    : m.content,
            }) as AgentSdkMessage);

    let userContent: string | unknown[] = input.userContent ?? input.userMessage;
    if (replay && replay.supportsVision && replay.carryRecentImages > 0) {
        const everything: Array<{ role?: string; content?: unknown }> = [
            ...(input.systemPrompt ? [{ role: 'system', content: input.systemPrompt }] : []),
            ...history,
            { role: 'user', content: userContent },
        ];
        const sent = replay.window
            ? sdkContextWindow(everything, { ...replay.window, hasSummary: Boolean(input.carried?.summaryRecords?.length) })
            : everything;
        const visible = referencedImageIds(sent);
        const missing = recentImageAttachments(input.transcript, replay.carryRecentImages)
            .filter((image) => !visible.has(image.fileId))
            .filter((image) => !replay.availableFileIds || replay.availableFileIds.has(image.fileId));
        userContent = withEarlierImages(userContent as string | ContentPart[], missing);
    }
    return {
        toolHistory: [],
        toolHistoryArchived: [],
        summaries: [],
        summaryRecords: [],
        ...(input.carried ?? {}),
        messages: [
            ...(input.systemPrompt ? [{ role: 'system', content: input.systemPrompt } as AgentSdkMessage] : []),
            ...history,
            { role: 'user', content: userContent } as AgentSdkMessage,
        ],
    } as AgentSdkSmartState;
}

/**
 * The input state for continuing a session with NO new user message: the carried
 * state as it ended (the model resumes after its last tool results), with the
 * system prompt in front when the surface hands it over as a message.
 */
export function buildContinueInputState(input: {
    carried: CarriedState;
    systemPrompt?: string;
}): AgentSdkSmartState {
    return {
        toolHistory: [],
        toolHistoryArchived: [],
        summaries: [],
        summaryRecords: [],
        ...input.carried,
        messages: [
            ...(input.systemPrompt ? [{ role: 'system', content: input.systemPrompt } as AgentSdkMessage] : []),
            ...(input.carried.messages ?? []),
        ],
    } as AgentSdkSmartState;
}

// ── Turn outcome ────────────────────────────────────────────────────────────

export type AgentStopReason =
    /** The run ended with a final answer. */
    | 'completed'
    /** A `limits` budget (wall clock, output tokens, cost) stopped the loop. */
    | 'limit'
    /** The run was cancelled. */
    | 'cancelled'
    /** The run is waiting for input no console channel can deliver (approval, a question). */
    | 'paused'
    /** The run stopped for a person but cannot be continued (its paused state could not be stored). */
    | 'error';

export interface AgentTurnOutcome {
    stopReason: AgentStopReason;
    /** The SDK's own wording, e.g. "maxWallClockMs (30000ms) exceeded". */
    stopDetail?: string;
    /**
     * The answer to return. On a normal run this is `result.content`. On a
     * run that stopped early with no answer it is the last text the agent
     * wrote during the run, if any — never a newly generated one.
     */
    content: string;
    /** True when `content` is partial work rather than a final answer. */
    partial: boolean;
}

/** Messages the SDK injects itself; their text is not the agent's answer. */
function isSyntheticText(message: LooseMessage): boolean {
    return Array.isArray(message.tool_calls) && message.tool_calls.some((call) => {
        const fn = call.function as { name?: string } | undefined;
        return (call.name ?? fn?.name) === 'summarize_context';
    });
}

/** The open pause is a tool call only the page embedding the chat can answer. */
function waitsOnHostPage(state: unknown): boolean {
    const pending = (state as { pendingUserQuestions?: Array<{ status?: string; metadata?: Record<string, unknown> }> } | undefined)?.pendingUserQuestions;
    return (pending ?? []).some((entry) => entry.status === 'pending' && clientToolMeta(entry) !== null);
}

/**
 * The run waits for the person to connect their own account to an MCP server (the `mcpOAuth` entry agentMcpOAuth.ts
 * writes; read here by its key so this file does not load the OAuth owner rules and the mailer behind them).
 */
function waitsOnSignIn(state: unknown): boolean {
    const pending = (state as { pendingUserQuestions?: Array<{ status?: string; metadata?: Record<string, unknown> }> } | undefined)?.pendingUserQuestions;
    return (pending ?? []).some((entry) => entry.status === 'pending' && typeof entry.metadata?.mcpOAuth === 'object' && entry.metadata.mcpOAuth !== null);
}

function questionWaitDetail(state: unknown): string {
    if (waitsOnHostPage(state)) return 'waiting for the host page to run a tool';
    if (waitsOnSignIn(state)) return 'waiting for the person to connect their account';
    return 'waiting for an answer to a question';
}

export function describeTurnOutcome(
    result: Pick<AgentSdkInvokeResult, 'content' | 'state'>,
    /** How many messages the run started with — only text written after that counts. */
    inputMessageCount: number,
    /** How the run's last model call ended at its output limit, as the chat model reported it (outputLimitNotice.ts). */
    outputLimit?: OutputLimitReport,
): AgentTurnOutcome {
    const ctx = ((result.state as { ctx?: Record<string, unknown> } | undefined)?.ctx ?? {}) as Record<string, unknown>;
    const content = result.content || '';

    let stopReason: AgentStopReason = 'completed';
    let stopDetail: string | undefined;
    if (typeof ctx.__limitBreached === 'string' || ctx.__limitBreached) {
        stopReason = 'limit';
        stopDetail = typeof ctx.__limitBreached === 'string' ? ctx.__limitBreached : undefined;
    } else if (ctx.__cancelled) {
        stopReason = 'cancelled';
        const cancelled = ctx.__cancelled as { reason?: unknown };
        stopDetail = typeof cancelled?.reason === 'string' ? cancelled.reason : undefined;
    } else if (ctx.__awaitingApproval || ctx.__awaitingUserQuestion || ctx.__paused) {
        stopReason = 'paused';
        stopDetail = ctx.__awaitingApproval
            ? 'waiting for a tool approval'
            : ctx.__awaitingUserQuestion
                ? questionWaitDetail(result.state)
                : undefined;
    }

    // The model's last call ended at its output limit (gatewayChatModel.ts): either it
    // could not fit an answer even after a raised retry, and the turn ended gracefully
    // with a notice, or its answer was cut off and is partial. The chat model reports
    // it; the text of `content` is never read for it.
    if (stopReason === 'completed' && outputLimit) {
        return {
            stopReason: 'limit',
            stopDetail: outputLimitStopDetail(outputLimit),
            content,
            partial: true,
        };
    }

    if (stopReason === 'completed' || content.trim()) {
        return { stopReason, ...(stopDetail ? { stopDetail } : {}), content, partial: stopReason !== 'completed' };
    }

    // Stopped early with nothing to say: return the last thing the agent DID
    // write this run (the text next to a tool call, typically "checking the
    // infra logs next…"), so the caller sees how far it got.
    const messages = ((result.state as { messages?: LooseMessage[] } | undefined)?.messages ?? []);
    let lastText = '';
    for (let i = messages.length - 1; i >= Math.max(0, inputMessageCount); i -= 1) {
        const message = messages[i];
        if (roleOf(message) !== 'assistant' || isSyntheticText(message)) continue;
        const text = chunkText(message.content).trim();
        if (text) {
            lastText = text;
            break;
        }
    }
    return { stopReason, ...(stopDetail ? { stopDetail } : {}), content: lastText, partial: true };
}

// ── Context compaction (summarization) ──────────────────────────────────────

/**
 * One context summarization that happened during a turn — the stored shape,
 * built from the SDK's `summarization` event.
 */
export function compactionFromEvent(event: AgentSdkSummarizationEvent): IAgentTurnCompaction {
    const structured = event.structuredSummary as (AgentSdkSummarizationEvent['structuredSummary'] & {
        user_directives?: string[];
        user_directive_sources?: Record<string, string>;
    }) | undefined;
    const notes = event.integrity?.notes ?? [];
    // agent-sdk ≥ 0.15 reports the model and the directives it refused to keep.
    const extra = event as AgentSdkSummarizationEvent & {
        model?: string;
        droppedDirectives?: Array<{ directive: string; reason: string; sourceQuote?: string }>;
        /** agent-sdk ≥ 0.20: `fallback` when the summarizer call failed and a local summary was used. */
        status?: string;
    };
    const directiveSources = structured?.user_directive_sources;
    return {
        at: new Date().toISOString(),
        ...(typeof extra.model === 'string' && extra.model ? { model: extra.model } : {}),
        ...(Array.isArray(extra.droppedDirectives) && extra.droppedDirectives.length > 0
            ? { droppedDirectives: extra.droppedDirectives }
            : {}),
        ...(typeof event.messagesCompressed === 'number' ? { messagesCompressed: event.messagesCompressed } : {}),
        ...(typeof event.tokenCountBefore === 'number' ? { tokensBefore: event.tokenCountBefore } : {}),
        ...(typeof event.tokenCountAfter === 'number' ? { tokensAfter: event.tokenCountAfter } : {}),
        ...(typeof event.durationMs === 'number' ? { durationMs: event.durationMs } : {}),
        ...(typeof event.inputTokens === 'number' ? { inputTokens: event.inputTokens } : {}),
        ...(typeof event.outputTokens === 'number' ? { outputTokens: event.outputTokens } : {}),
        ...(structured
            ? {
                summary: {
                    ...(structured.user_directives?.length ? { userDirectives: structured.user_directives } : {}),
                    ...(directiveSources && Object.keys(directiveSources).length > 0 ? { directiveSources } : {}),
                    ...(structured.stable_facts?.length
                        ? { facts: structured.stable_facts.map((fact) => ({ key: fact.key, value: fact.value })) }
                        : {}),
                    ...(structured.active_goals?.length ? { goals: structured.active_goals } : {}),
                    ...(structured.open_questions?.length ? { openQuestions: structured.open_questions } : {}),
                    ...(structured.discarded_obsolete?.length ? { discarded: structured.discarded_obsolete } : {}),
                },
            }
            : {}),
        ...(notes.length > 0 ? { integrityNotes: notes } : {}),
        // The SDK reports a failed summarizer call as a summarization event
        // whose token count did not move — the fallback summary was local.
        ...(extra.status === 'fallback' || notes.some((note) => /fallback/i.test(note)) ? { failed: true } : {}),
    };
}

/**
 * The tool results a turn's compaction replaced with a placeholder, found by
 * comparing the transcript before and after: the SDK's event says HOW MANY,
 * this says WHICH.
 */
export function compactedToolResults(
    before: AgentSdkMessage[],
    after: AgentSdkMessage[] | undefined,
): Array<{ toolName: string; toolCallId: string }> {
    const placeholder = /^(SUMMARIZED|ARCHIVED_TOOL_RESPONSE|SUMMARIZED_TOOL_RESPONSE|STRUCTURED_TOOL_RESPONSE|DROPPED_TOOL_RESPONSE)/;
    const placeholders = (messages: AgentSdkMessage[]) => (messages as LooseMessage[]).filter(
        (m): m is LooseMessage & { tool_call_id: string } => m.role === 'tool' && typeof m.tool_call_id === 'string'
            && typeof m.content === 'string' && placeholder.test(m.content),
    );
    const wasPlaceholder = new Set(placeholders(before).map((m) => m.tool_call_id));
    return placeholders(after ?? [])
        .filter((m) => m.name !== 'summarize_context' && !wasPlaceholder.has(m.tool_call_id))
        .map((m) => ({ toolName: typeof m.name === 'string' ? m.name : 'tool', toolCallId: m.tool_call_id }));
}

// ── Cost ────────────────────────────────────────────────────────────────────

/**
 * The SDK's estimator, with the cache-write slot a later SDK passes (0.20's args have
 * none, so a live call simply omits it).
 */
export type CostModelContext = { providerDriver?: string; modelId?: string };

export type AgentCostEstimator = (args: Parameters<CostEstimator>[0] & { cacheWriteTokens?: number }) => number;

/**
 * The USD of ONE model call, for a model paid with credits (it has no token price: a call is charged by its tier).
 * Null when it cannot be priced.
 */
export type AgentCallPricer = (usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number }) => number | null;

/**
 * The SDK enforces `limits.maxCostUsd` only through a `costEstimator` — with
 * none, the limit was silently a no-op. Prices each model call from the
 * console model's own `pricing`, the same numbers the bill uses.
 *
 * `models` maps every name a call may be reported under (model id, key) to its
 * pricing; `fallback` prices a call whose name matches nothing — the agent's
 * own model, which makes the cap err on the side of stopping.
 */
export function buildCostEstimator(
    models: Array<{
        names: Array<string | undefined>;
        pricing?: IModelPricing | null;
        /** Driver + model id: lets a Claude cache write be priced at its assumed rate. */
        model?: CostModelContext;
        /** A model with no price of its own that must not be priced at the fallback rate (a sub-agent's). */
        noFallback?: boolean;
        /** A model paid with credits: each call is priced by this instead of `pricing`. */
        price?: AgentCallPricer;
    }>,
    fallback: IModelPricing | null | undefined,
    calculate: (pricing: IModelPricing, usage: { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; cachedWriteTokens?: number }, model?: CostModelContext) => { totalCost: number },
    fallbackModel?: CostModelContext,
    /** The agent's own model when it is paid with credits: prices a call whose name matches nothing, as `fallback` does. */
    fallbackPrice?: AgentCallPricer,
): AgentCostEstimator | undefined {
    // A pricing record of zeros is "nobody entered prices", not "free": it
    // would price every call at $0 and the cap would never fire.
    const priced = (pricing: IModelPricing | null | undefined): pricing is IModelPricing =>
        !!pricing && ((pricing.inputTokenPer1M ?? 0) > 0 || (pricing.outputTokenPer1M ?? 0) > 0);
    const fallbackPricing = fallbackPrice ? undefined : priced(fallback) ? fallback : undefined;
    const byName = new Map<string, { pricing?: IModelPricing; price?: AgentCallPricer; model?: CostModelContext }>();
    const unpriced = new Set<string>();
    for (const entry of models) {
        if (entry.price) {
            for (const name of entry.names) if (name) byName.set(name.toLowerCase(), { price: entry.price });
            continue;
        }
        if (!priced(entry.pricing)) {
            if (entry.noFallback) for (const name of entry.names) if (name) unpriced.add(name.toLowerCase());
            continue;
        }
        for (const name of entry.names) if (name) byName.set(name.toLowerCase(), { pricing: entry.pricing, model: entry.model });
    }
    if (byName.size === 0 && !fallbackPricing && !fallbackPrice) return undefined;
    // agent-sdk >= 0.21 passes `cacheWriteTokens` in the estimator args, so the live
    // budget stop prices a cache write at its own rate, as `priceAgentTurn` does
    // post-turn. `inputTokens` is the whole prompt, cache read + write included (the
    // gateway's canonical usage).
    return (args) => {
        const name = args.modelName?.toLowerCase();
        // A sub-agent's model nobody priced counts as free here (the owner is warned) rather than at the parent's rate.
        if (name && !byName.has(name) && unpriced.has(name)) return 0;
        const hit = name ? byName.get(name) : undefined;
        const callPrice = hit ? hit.price : fallbackPrice;
        if (callPrice) {
            return callPrice({
                inputTokens: Number(args.inputTokens) || 0,
                outputTokens: Number(args.outputTokens) || 0,
                cachedInputTokens: Number(args.cachedInputTokens) || 0,
            }) ?? 0;
        }
        const pricing = hit ? hit.pricing : fallbackPricing;
        if (!pricing) return 0;
        return calculate(pricing, {
            inputTokens: args.inputTokens,
            outputTokens: args.outputTokens,
            cachedInputTokens: args.cachedInputTokens,
            cachedWriteTokens: args.cacheWriteTokens,
        }, hit ? hit.model : fallbackModel).totalCost;
    };
}

/**
 * A turn the caller's signal aborted is a cancelled turn even when the SDK reports
 * it as finished: a text stream that is cut short ends like a normal one, with no
 * cancellation mark on the run. What was written so far stays as the answer.
 */
export function endedByCallerAbort(outcome: AgentTurnOutcome, signal: AbortSignal | undefined): AgentTurnOutcome {
    if (!signal?.aborted || outcome.stopReason !== 'completed') return outcome;
    return { ...outcome, stopReason: 'cancelled', stopDetail: 'aborted', partial: true };
}
