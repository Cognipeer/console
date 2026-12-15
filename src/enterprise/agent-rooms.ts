/**
 * Session rooms seam — COMMUNITY (open-source) edition.
 *
 * Session rooms (an agent's sessions shared by scope, messages written into a session while its agent works, the
 * people of a session) ship with the Enterprise overlay as the separately licensed module `agent-rooms`. The
 * community core keeps the data a room is made of — the room fields of a session (`IAgentConversation.scopeKind`,
 * `scopeSubject`, `ownerUserId`), an agent's `config.session` and a trigger's `session` —
 * and reaches the module only through this seam.
 *
 * Contract:
 *   - Nothing is registered in the community edition: `getAgentRoomsHost()` answers null, and every helper below
 *     answers as an agent without rooms does: a message opens or continues its own session, a busy session answers
 *     409, a turn takes nothing in, nothing is delivered elsewhere.
 *   - The overlay calls `registerAgentRoomsHost(...)` once at load, from its `registry.ts`. This is a separate
 *     community file (NOT replaced by the overlay), so the `registry.ts` seam shape and SEAM_CONTRACT_VERSION do not
 *     change because of it.
 *   - Licensing is the host's job: for a tenant whose license does not include `agent-rooms`, the host answers the
 *     way the community edition does (no room, nothing queued, nothing taken in, nobody let in).
 *   - A single conversation (a session that is not a room) uses the same inbox when its agent's `config.busy` says so:
 *     its owner's message waits while the agent works. That is not the rooms feature; the host checks the agents.
 *   - The run service registers how a follow-up run starts (`registerRoomInboxRunStarter`): the host calls it when a
 *     turn ended with messages still waiting. The host never imports the run service (a cycle).
 *
 * Leaf module on purpose: type imports only, so the overlay registry can import it at load time without creating a
 * cycle. Shapes are structural; the module's own types (inbox items, bindings, people) stay in the overlay.
 */
import type { DatabaseProvider } from '@/lib/database/provider/contract';
import type {
    AgentSessionScopeKind,
    IAgentConfig,
    IAgentConversation,
    IAgentConversationMessage,
    IAgentRun,
    IAgentSessionCallOverride,
    IAgentSessionOverride,
} from '@/lib/database/provider/types.domain';
import type { EmbeddedRunContext } from '@/lib/services/agents/agentClientTools';
import type { AgentRuntimeContext } from '@/lib/services/runtimeContext';

// ── Run metadata the core reads ─────────────────────────────────────────────

/** `run.metadata` key: the room route (binding key) a channel message came through; its surface answers it. */
export const ROOM_ORIGIN_RUN_KEY = 'room_origin';
/** `run.metadata` key + value of a follow-up run that answers the messages waiting in a room. */
export const ROOM_INBOX_RUN_KEY = 'room_inbox';
export const ROOM_INBOX_RUN_VALUE = 'drain';

/** A follow-up run of a room (`ROOM_INBOX_RUN_KEY`): its user message is read from the room when it starts. */
export function isRoomInboxRun(run: Pick<IAgentRun, 'metadata'>): boolean {
    return run.metadata?.[ROOM_INBOX_RUN_KEY] === ROOM_INBOX_RUN_VALUE;
}

/** The room route a run's message came through (`run.metadata.room_origin`), when a channel set one. */
export function roomOriginBindingKey(run: Pick<IAgentRun, 'metadata'>): string | undefined {
    const origin = run.metadata?.[ROOM_ORIGIN_RUN_KEY];
    return typeof origin === 'string' && origin.startsWith('bind_') ? origin : undefined;
}

// ── Shapes ──────────────────────────────────────────────────────────────────

/** Who wrote a message into a room, and from where (`portal`, `studio`, `api`, `slack`, `teams`, `trigger`, …). */
export interface RoomSender {
    kind: string;
    userId?: string | null;
    display?: string | null;
}

/** Where a message to an agent comes from, with what the room's scope may read of it. */
export interface RoomEntryRequest {
    tenantId: string;
    projectId: string;
    agentKey: string;
    /** The config the turn runs with (the published or the pinned version). */
    agentConfig: IAgentConfig | undefined;
    /** Owns a room no person stands behind (workspace / key / trigger scope). */
    agentOwnerUserId: string;
    /**
     * Session settings that apply on top of the agent's, in order (a trigger's, an API call's). An API call's may name
     * the room key itself (`key`, with `scope: key`).
     */
    overrides?: ReadonlyArray<IAgentSessionCallOverride | IAgentSessionOverride | null | undefined>;
    entry: {
        kind: 'trigger' | 'api' | 'studio' | 'reminder' | 'agent';
        /** The person the room is for (a `user` room's subject); for a trigger, its owner. */
        subjectUserId?: string | null;
        /** `trigger` scope. */
        triggerId?: string | null;
        /** What a `key` scope reads (`metadata.*`, `variables.*`, `event.*`). */
        metadata?: Record<string, unknown> | null;
        variables?: Record<string, unknown> | null;
        event?: unknown;
    };
    /** Title of a room this entry opens. */
    title?: string;
    now?: Date;
}

/** The room an entry joins. */
export interface RoomJoin {
    conversation: IAgentConversation;
    /** How it was found: an existing route, the scope's room, or a new room. */
    via: 'binding' | 'scope' | 'new';
}

/**
 * A message for a session whose agent is working right now: a room, or a single conversation whose agent takes messages
 * in while it works (`config.busy`; only the conversation's owner writes there).
 */
export interface RoomBusyMessage {
    conversation: IAgentConversation;
    /** The config the session's turns run with: decides `steer`, `queue` or `reject`. */
    config: Pick<IAgentConfig, 'session' | 'busy'> | null | undefined;
    overrides?: ReadonlyArray<IAgentSessionOverride | null | undefined>;
    text: string;
    from: RoomSender;
    metadata?: Record<string, unknown> | null;
    /**
     * The most the sender asks for (an API call's `session.when_busy`): `queue` keeps the message out of the running
     * turn even where the agent takes messages in. The agent's own setting stays the ceiling.
     */
    atMost?: 'steer' | 'queue';
    /**
     * How the caller would run this message's turn were the session idle (its runtime context; a page's tools): the
     * follow-up run that answers it runs so too. Set by the server side of the channel, never from the request's
     * metadata (`QueuedRunContext`).
     */
    runContext?: QueuedRunContext | null;
}

/** A message the platform itself writes into a session (see `AgentRoomsHost.enqueueSystemInput`). */
export interface SystemSessionInput {
    conversation: IAgentConversation;
    text: string;
    /** Shown in the transcript label (the sub-agent's name). */
    display: string;
    /** Stable per event: a retried call does not queue the message twice. */
    idempotencyKey: string;
    metadata?: Record<string, unknown> | null;
    /** The person the message is on behalf of, with the context their turn ran with: the follow-up turn keeps both. */
    userId?: string;
    runtimeContext?: AgentRuntimeContext;
    /**
     * The agent version the follow-up turn runs (`null`: the draft): the one the turn that caused this message ran
     * (`QueuedRunContext.agentVersion`). Absent: the published version, as for any queued message.
     */
    agentVersion?: number | null;
}

/** What a busy session does with a new message, by its agent's setting: take it in, queue it, or refuse it. */
export type SessionBusyMode = 'steer' | 'queue' | 'off';

/** The scopes an API call may ask for (`session.scope`); `trigger` is a trigger's own. */
export type ApiSessionScope = Exclude<AgentSessionScopeKind, 'trigger'>;

/** Why an API call may not put its message in a session of the scope it asked for. */
export interface ApiSessionScopeRefusal {
    status: 400 | 403;
    code: 'session_scope_unavailable' | 'session_scope_not_allowed';
    message: string;
}

/** A room as the client API describes it. */
export interface RoomSummary {
    /** People who take part by name (the owner, people invited or let in by a link); not those the agent's rule lets write. */
    participants: number;
}

/** A message that now waits in a room. `body` is what the API answers with (`object: 'session.input'`). */
export interface QueuedRoomMessage {
    id: string;
    mode: 'steer' | 'queue';
    body: Record<string, unknown>;
}

/** The room's waiting list is full: 429 `session_queue_full`. Thrown by `queueBusyRoomMessage`. */
export class RoomInboxFullError extends Error {
    readonly code = 'session_queue_full' as const;
    constructor(public readonly limit: number) {
        super(`This session already has ${limit} queued messages.`);
        this.name = 'RoomInboxFullError';
    }
}

/**
 * What one turn hands the SDK so that messages written into its room while it works reach it between steps
 * (agent-sdk `drainPendingInputs`). `taken` is opaque to the core: it only hands it back to `deliverRoomTurnSoon`.
 */
export interface RoomSteeringTap {
    /** Spread into the SDK `invoke` options; empty when nothing can be taken in. */
    readonly invokeOptions: Record<string, unknown>;
    /** What this turn took in, in order (the module's own items). */
    readonly taken: ReadonlyArray<unknown>;
    /** The taken messages as transcript messages, stored after the turn's own user message. */
    transcriptMessages(resultMessages?: ReadonlyArray<unknown>): IAgentConversationMessage[];
    /** The turn stored what it took in: `release` keeps it consumed. */
    keep(): void;
    /** The turn ends. Anything it took in but did not store goes back to the room. Once only; never throws. */
    release(): Promise<void>;
}

export interface RoomSteeringRequest {
    db: DatabaseProvider;
    /** Whose license decides whether anything is taken in. */
    tenantId: string;
    /**
     * The turn's session. A session that is not a room takes its owner's messages in only when the agent's
     * `config.busy` says `steer`.
     */
    conversation: Pick<IAgentConversation, '_id' | 'scopeKind'> | null | undefined;
    /** Names this turn in the room (the run id, or a dashboard turn's reservation id). */
    claimId: string;
    config: Pick<IAgentConfig, 'session' | 'busy'> | null | undefined;
    /**
     * Called with what was taken in, as it is taken (for the session's event log). `content` is the text the turn reads
     * and the transcript keeps for it, so a chat following the turn live shows the same message as one opened later.
     * The event names the message by the inbox item's `id` (the transcript gives it its own id once the turn is stored).
     */
    onTaken?: (items: ReadonlyArray<{ id: string; from: RoomSender; content: string }>) => void;
}

/**
 * A waiting message named by its id. A turn continued after an approval knows the messages it answers only by the ids
 * its first leg stored; the module reads them back (`RoomTurnDelivery.items` may hold these next to its own items).
 */
export interface RoomInputRef {
    inputId: string;
}

export function roomInputRef(inputId: string): RoomInputRef {
    return { inputId };
}

/** A turn of a room ended: its answer also goes where the people it took in wrote from (a channel thread). */
export interface RoomTurnDelivery {
    tenantDbName: string;
    tenantId: string;
    conversation: IAgentConversation | null | undefined;
    text: string;
    /** `RoomSteeringTap.taken` and `RoomInboxTake.items` of the turn, and `RoomInputRef`s of messages it answers. */
    items: ReadonlyArray<unknown>;
    /** The route the turn itself came through: its own surface answers it, so delivery leaves it out. */
    originBindingKey?: string | null;
    runId?: string | null;
}

/** A follow-up run of a room ended. */
export interface RoomInboxRunEnd {
    tenantDbName: string;
    tenantId: string;
    conversationId: string;
    runId: string;
    status: 'succeeded' | 'failed' | 'canceled';
    /** `worker_lost`: the reconciler ended it, its node having stopped under it for good (its recoveries spent). */
    errorReason?: string;
}

/**
 * How the turn of a queued message runs, as the channel that queued it runs one when the agent is idle: its runtime
 * context (a portal's `source` and metadata) and the tools of the page a portal is embedded in. The server side of
 * that channel writes it with the message (never the message's own metadata), and only the follow-up run that answers
 * the message reads it back (`roomInboxRunContext`), on every leg of that run.
 */
export interface QueuedRunContext {
    runtimeContext?: AgentRuntimeContext;
    embedded?: EmbeddedRunContext;
    /**
     * Only on a message the platform wrote (`SystemSessionInput.agentVersion`): the agent version the follow-up run
     * starts on (`null`: the draft), read from the first waiting message when the run is started.
     */
    agentVersion?: number | null;
}

/** The messages a follow-up run answers, already composed into one user message. */
export interface RoomInboxTake {
    userMessage: string;
    items: ReadonlyArray<unknown>;
}

/** Starts the follow-up run of a room (`isRoomInboxRun`). Registered by the run service. */
export type RoomInboxRunStarter = (input: {
    tenantDbName: string;
    conversation: IAgentConversation;
    userId: string;
    accountableUserId: string;
    /** The version the run starts on (`null`: the draft); absent: the published one (`QueuedRunContext.agentVersion`). */
    agentVersion?: number | null;
}) => Promise<'started' | 'busy' | 'unavailable'>;

/** A shape problem of `config.session` or a trigger's `session` (400). */
export interface RoomConfigIssue {
    field: string;
    message: string;
}

/**
 * The Enterprise rooms module. Every method answers "no room" for a tenant whose license does not include it.
 * None throws for a missing room: absent = the behaviour of an agent without rooms.
 */
export interface AgentRoomsHost {
    /**
     * Is the module on for this workspace? Off, the room fields a session still carries are plain data: the session
     * is an ordinary one again (its own source decides whether the dashboard may continue it). Never throws.
     */
    isActive(tenantId: string): Promise<boolean>;
    /** Shape problems of an agent's `config.session` (saved with the agent). */
    validateSessionConfig(value: unknown, field?: string): RoomConfigIssue[];
    /** Shape problems of a trigger's `session` override. */
    validateSessionOverride(value: unknown, field?: string): RoomConfigIssue[];
    /** The room an entry joins (opening or rotating it when needed), or null: the entry opens its own session. */
    joinRoom(db: DatabaseProvider, request: RoomEntryRequest): Promise<RoomJoin | null>;
    /**
     * A message for a busy session: queued for its agent (`steer` / `queue`), or null when the session refuses it
     * (`reject`; a single conversation whose agent says `off` or whose owner did not write it; no license). Throws
     * `RoomInboxFullError` when the list is full. The host starts the follow-up run itself if the turn ended meanwhile.
     */
    queueBusyMessage(db: DatabaseProvider, message: RoomBusyMessage): Promise<QueuedRoomMessage | null>;
    /**
     * A message the PLATFORM writes into a session (a background sub-agent's result): queued as `queue` for the next
     * turn, whatever the agent's busy setting, and the follow-up run is started if the session is idle. Null when the
     * session's inbox is off (no license). Throws `RoomInboxFullError` when the list is full. An `idempotencyKey` makes
     * a second write of the same event a no-op.
     */
    enqueueSystemInput(db: DatabaseProvider, input: SystemSessionInput): Promise<QueuedRoomMessage | null>;
    /** Whether `enqueueSystemInput` would take a message for this session (its inbox is on). Never throws. */
    systemInputAvailable(conversation: Pick<IAgentConversation, 'tenantId' | 'scopeKind'>): Promise<boolean>;
    /** A turn of the room ended: start the follow-up run if messages still wait. Fire-and-forget. */
    dispatchSoon(tenantDbName: string, conversationId: string): void;
    steeringTap(request: RoomSteeringRequest): RoomSteeringTap;
    /** Fire-and-forget delivery of a room turn's answer to the routes its messages came from. */
    deliverTurnSoon(db: DatabaseProvider, delivery: RoomTurnDelivery): void;
    /** A follow-up run starts: take what waits (null = nothing left; the run ends without a model call). */
    takeInboxForRun(db: DatabaseProvider, conversation: IAgentConversation, runId: string): Promise<RoomInboxTake | null>;
    /**
     * The context the run owner's (`userId`) own message among those `runId` took was queued with; undefined when none
     * carried one. Reads what the run took (never takes anything): the run asks on every leg (its first, and going on
     * from its checkpoint, after a pause is answered or after its budget was raised). `since`: when the run was made
     * (nothing it took is older). Optional: a host without it gives none.
     */
    inboxRunContext?(
        db: DatabaseProvider,
        conversation: IAgentConversation,
        run: { runId: string; userId: string; since?: Date },
    ): Promise<QueuedRunContext | undefined>;
    /**
     * A follow-up run ended (`isRoomInboxRun`): what it took from the room and did not store goes back to the room's
     * waiting list, in its original order. Returns how many went back (the host then decides when the next try is;
     * the caller does not dispatch for them at once). Optional: a host without it gives nothing back.
     */
    releaseInboxForRun?(db: DatabaseProvider, run: RoomInboxRunEnd): Promise<number>;
    /** The session is deleted: drop its room records (pointer, people, routes, waiting messages, links). */
    deleteRoomRecords(db: DatabaseProvider, conversationId: string): Promise<void>;
    /**
     * May this person read (`read`) or write into (`write`) the room on its own rule, without the right to see other
     * people's sessions? Never for a session that is not a room; never without the license. Never throws.
     */
    letsIn(db: DatabaseProvider, request: {
        tenantId: string;
        conversation: IAgentConversation;
        config: Pick<IAgentConfig, 'session' | 'busy'> | null | undefined;
        userId: string;
        need: 'read' | 'write';
    }): Promise<boolean>;
    /**
     * What the busy session does with a new message by its agent's setting: a room's (`session.whenBusy`, `config.busy`),
     * a single conversation's (`config.busy`, absent = off). `off` also when its inbox is not on for the workspace.
     */
    busyMode?(request: { conversation: IAgentConversation; config: Pick<IAgentConfig, 'session' | 'busy'> | null | undefined }): Promise<SessionBusyMode>;
    /**
     * May an API call put its message in a session of `scope` (`session.scope`)? Null = yes. A shared scope needs the
     * rooms feature, and one that is not the agent's own needs the agent's `session.apiScope`.
     */
    apiScopeRefusal?(request: {
        tenantId: string;
        config: Pick<IAgentConfig, 'session'> | null | undefined;
        scope: ApiSessionScope;
    }): Promise<ApiSessionScopeRefusal | null>;
    /** The room's people, for the client API's session object. Null for a session that is not a room. */
    describeRoom?(db: DatabaseProvider, request: {
        conversation: Pick<IAgentConversation, '_id' | 'projectId' | 'scopeKind'>;
        /** The config of the session's agent (an agent with a knowledge base keeps its room its owner's alone). */
        config: Pick<IAgentConfig, 'session' | 'busy'> | null | undefined;
    }): Promise<RoomSummary | null>;
    /**
     * The message store migration: every scope's rooms (a room rotated before rooms stopped rotating left one per
     * period) become one, the latest, holding all their messages in time order. Without `apply` it only counts.
     * Optional: a host without it merges nothing.
     */
    mergeScopedRooms?(db: DatabaseProvider, options: RoomMergeOptions): Promise<RoomMergeReport>;
}

export interface RoomMergeOptions {
    apply: boolean;
    /** A line for the operator: a scope left for a later run, and why. */
    onProgress?: (line: string) => void;
    /** How long a scope waits for a turn or a write in an earlier room to end before it is left for a later run (10 s). */
    fenceWaitMs?: number;
}

/** What `mergeScopedRooms` found (dry run) or did. */
export interface RoomMergeReport {
    /** Scopes that held more than one room (the ones merged, and the ones skipped, in a dry run and an apply alike). */
    scopes: number;
    /** Rooms merged into the latest of their scope (and deleted). */
    rooms: number;
    /** Messages moved into the latest rooms. */
    messages: number;
    /** Rows that pointed at a merged room and now point at the latest: feedback, files, runs, people, routes, canvases. */
    references: number;
    /**
     * Scopes whose earlier rooms (all or some) were left where they were, for a later run: an append to the latest room
     * still writing, a copy found incomplete, or a database that cannot move messages in one step.
     */
    skipped: number;
    /** Why, when one reason held them all (a MongoDB server without transactions). */
    skippedReason?: string;
    /**
     * The kind of hold behind `skipped`, for a caller that decides by it: `transactions_required` (the database cannot
     * merge rooms until it has transactions: nothing a later run does changes that) or `scopes_busy` (a turn, a write or
     * waiting input: a later run merges them). Absent when nothing was skipped.
     */
    skippedCode?: RoomMergeSkippedCode;
}

export type RoomMergeSkippedCode = 'transactions_required' | 'scopes_busy';

/** `mergeScopedRooms` of the host, or nothing merged without one (the community edition has no rotated rooms). */
export async function mergeScopedRooms(db: DatabaseProvider, options: RoomMergeOptions): Promise<RoomMergeReport> {
    return host?.mergeScopedRooms ? host.mergeScopedRooms(db, options) : { scopes: 0, rooms: 0, messages: 0, references: 0, skipped: 0 };
}

let host: AgentRoomsHost | null = null;
let inboxRunStarter: RoomInboxRunStarter | null = null;

/** Called once by the Enterprise overlay at load. */
export function registerAgentRoomsHost(next: AgentRoomsHost | null): void {
    host = next;
}

export function getAgentRoomsHost(): AgentRoomsHost | null {
    return host;
}

/** Called once by the run service at load. */
export function registerRoomInboxRunStarter(starter: RoomInboxRunStarter | null): void {
    inboxRunStarter = starter;
}

export function getRoomInboxRunStarter(): RoomInboxRunStarter | null {
    return inboxRunStarter;
}

// ── What the core calls (each answers like an agent without rooms when no host is registered) ──

const NO_STEERING: RoomSteeringTap = {
    invokeOptions: {},
    taken: [],
    transcriptMessages: () => [],
    keep: () => undefined,
    release: async () => undefined,
};

export function validateAgentSessionConfig(value: unknown, field = 'session'): RoomConfigIssue[] {
    return host ? host.validateSessionConfig(value, field) : [];
}

export function validateTriggerSessionOverride(value: unknown, field = 'session'): RoomConfigIssue[] {
    return host ? host.validateSessionOverride(value, field) : [];
}

export async function joinAgentRoom(db: DatabaseProvider, request: RoomEntryRequest): Promise<RoomJoin | null> {
    return host ? host.joinRoom(db, request) : null;
}

/**
 * A busy session's message: a room's, or a single conversation's (the host decides from the agent's `config.busy`).
 * A caller that must not queue a single conversation's message (it has no way to show it waiting) checks `scopeKind`.
 */
export async function queueBusyRoomMessage(db: DatabaseProvider, message: RoomBusyMessage): Promise<QueuedRoomMessage | null> {
    if (!host) return null;
    return host.queueBusyMessage(db, message);
}

/** Whether a platform-written message can reach this session (its inbox is on); false without a host (the community build). */
export async function systemSessionInputAvailable(conversation: Pick<IAgentConversation, 'tenantId' | 'scopeKind'>): Promise<boolean> {
    if (!host) return false;
    try {
        return await host.systemInputAvailable(conversation);
    } catch {
        return false;
    }
}

/** A platform-written message for a session (`AgentRoomsHost.enqueueSystemInput`); null without a host or a license. */
export async function enqueueSystemSessionInput(db: DatabaseProvider, input: SystemSessionInput): Promise<QueuedRoomMessage | null> {
    if (!host) return null;
    return host.enqueueSystemInput(db, input);
}

/** Whether the rooms module is on for the workspace; false without a host (the community build). */
export async function agentRoomsActive(tenantId: string | null | undefined): Promise<boolean> {
    return host && tenantId ? host.isActive(tenantId) : false;
}

export function dispatchRoomInboxSoon(tenantDbName: string, conversationId: string | null | undefined): void {
    if (host && conversationId) host.dispatchSoon(tenantDbName, conversationId);
}

export function roomSteeringTap(request: RoomSteeringRequest): RoomSteeringTap {
    // (a single conversation too: the host takes nothing in unless its agent steers, `config.busy`)
    if (!host || !request.conversation?._id) return NO_STEERING;
    return host.steeringTap(request);
}

export function deliverRoomTurnSoon(db: DatabaseProvider, delivery: RoomTurnDelivery): void {
    if (host && delivery.conversation?.scopeKind) host.deliverTurnSoon(db, delivery);
}

export async function takeRoomInboxForRun(db: DatabaseProvider, conversation: IAgentConversation, runId: string): Promise<RoomInboxTake | null> {
    return host ? host.takeInboxForRun(db, conversation, runId) : null;
}

/** The context a follow-up run runs with (`AgentRoomsHost.inboxRunContext`); undefined without a host. */
export async function roomInboxRunContext(
    db: DatabaseProvider,
    conversation: IAgentConversation,
    run: { runId: string; userId: string; since?: Date },
): Promise<QueuedRunContext | undefined> {
    return host?.inboxRunContext ? host.inboxRunContext(db, conversation, run) : undefined;
}

/** A follow-up run ended: what it took and did not store goes back to the room. How many went back; 0 without a host. */
export async function releaseRoomInboxForRun(db: DatabaseProvider, run: RoomInboxRunEnd): Promise<number> {
    return host?.releaseInboxForRun ? host.releaseInboxForRun(db, run) : 0;
}

export async function deleteRoomRecords(db: DatabaseProvider, conversationId: string): Promise<void> {
    if (host) await host.deleteRoomRecords(db, conversationId);
}

export async function roomLetsIn(db: DatabaseProvider, request: Parameters<AgentRoomsHost['letsIn']>[1]): Promise<boolean> {
    if (!host || !request.conversation.scopeKind) return false;
    return host.letsIn(db, request);
}

/** What a busy session does with a new message by its agent's setting; `off` without a host (the community build: 409). */
export async function sessionBusyMode(request: Parameters<NonNullable<AgentRoomsHost['busyMode']>>[0]): Promise<SessionBusyMode> {
    return host?.busyMode ? host.busyMode(request) : 'off';
}

/** A shared scope asked of a workspace without the rooms feature. */
export const API_SESSION_SCOPE_UNAVAILABLE: ApiSessionScopeRefusal = {
    status: 400,
    code: 'session_scope_unavailable',
    message: 'Shared sessions (user, workspace, key) need the session rooms feature, which this workspace does not have. Leave session.scope out, or use "conversation".',
};

/**
 * May an API call put its message in a session of `scope`? `conversation` always; a shared scope only through the rooms
 * module (without it: 400 `session_scope_unavailable`, never a quiet fall back to a single conversation).
 */
export async function apiSessionScopeRefusal(request: Parameters<NonNullable<AgentRoomsHost['apiScopeRefusal']>>[0]): Promise<ApiSessionScopeRefusal | null> {
    if (request.scope === 'conversation') return null;
    return host?.apiScopeRefusal ? host.apiScopeRefusal(request) : API_SESSION_SCOPE_UNAVAILABLE;
}

/** The room's people for the client API; null for a session that is not a room, and without a host. */
export async function describeAgentRoom(
    db: DatabaseProvider,
    request: Parameters<NonNullable<AgentRoomsHost['describeRoom']>>[1],
): Promise<RoomSummary | null> {
    if (!host?.describeRoom || !request.conversation.scopeKind) return null;
    return host.describeRoom(db, request);
}
