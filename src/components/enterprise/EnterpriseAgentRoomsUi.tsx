'use client';

/**
 * The places where the agent screens reach the Session Rooms module (`agent-rooms`): the agent's Session section in
 * Build, a trigger's session override, and a session that is a room (its people, the messages waiting for its agent,
 * the composer while the agent works).
 *
 * Session rooms ship with the Enterprise overlay as a separately licensed module. The community build gets this file:
 * nothing is available and nothing is rendered, so the screens look and behave as they did before rooms. The
 * Enterprise overlay replaces it at the same path with the real parts, so keep every export and its props as they
 * are. The agent screens call the hooks in the same order on every render, so the community stubs are plain functions.
 */
import type { ReactNode } from 'react';
import type { IAgentBusyConfig, IAgentSessionConfig, IAgentSessionOverride } from '@/lib/database/provider/types.domain';

// ── Build: the agent's Session section ──────────────────────────────────────

export interface AgentRoomsBuildSectionInput {
    agentId: string;
    projectId?: string;
    /** The section's draft value (`config.session`); undefined = every conversation is its own session. */
    value: IAgentSessionConfig | undefined;
    onChange: (next: IAgentSessionConfig | undefined) => void;
    /** The agent's `config.busy` as the page holds it: what a message that arrives while the agent works gets. */
    busy?: IAgentBusyConfig;
    onBusyChange?: (next: IAgentBusyConfig | undefined) => void;
    /** The scope saved with the agent: what "open the room" opens. */
    savedScope: NonNullable<IAgentSessionConfig['scope']>;
    /**
     * The agent answers from a knowledge base in the draft the page holds (its own bindings, or an inline sub-agent's
     * engine): its sessions stay personal, so the section offers only the personal scopes and no invitations.
     */
    hasKnowledge?: boolean;
    /** The same, as saved with the agent (it decides what "open the room" opens). */
    savedHasKnowledge?: boolean;
    /**
     * Whether the draft calls the same agents by reference as the saved config. The server tells whether one of those
     * answers from a knowledge base; that answer holds for the draft only while it calls the same ones.
     */
    referencesUnchanged?: boolean;
    /** Changes when the agents the saved config calls change: the server is asked again. */
    savedRevision?: string;
    readOnly?: boolean;
}

export interface AgentRoomsBuildSection {
    /** False: Build leaves the Session section out (and out of its section index). */
    available: boolean;
    /** The section's one-line description. */
    description: string;
    body: ReactNode;
    /** Shown next to the section title (the scope in use), or null. */
    meta: ReactNode;
    /**
     * Whether the draft answers from a knowledge base, counting an agent it calls as a sub-agent (which only the server
     * reads); undefined: the page's own `hasKnowledge` stands.
     */
    hasKnowledge?: boolean;
}

export function useAgentRoomsBuildSection(input: AgentRoomsBuildSectionInput): AgentRoomsBuildSection {
    void input;
    return { available: false, description: '', body: null, meta: null };
}

// ── Triggers: a trigger's session override ──────────────────────────────────

export interface TriggerSessionSectionInput {
    /** The trigger's override; null = the agent's own session settings. */
    value: IAgentSessionOverride | null;
    onChange: (next: IAgentSessionOverride | null) => void;
    /** The agent's session settings, for the preview of where a fire lands. */
    agentSession?: IAgentSessionConfig;
    /** The trigger's name and prompt as the form holds them, for the preview of the message a fire leaves in a room. */
    triggerName?: string;
    prompt?: string;
    /** The next fire the form knows (a schedule or a one-off at a set time); the preview shows its time. */
    nextFireAt?: Date | null;
    /** Whether the override can be saved (a `key` scope needs a field to read the key from). */
    onValidityChange?: (valid: boolean) => void;
    /** The agent answers from a knowledge base (its draft as the page holds it): no fire lands in a shared room. */
    hasKnowledge?: boolean;
    readOnly?: boolean;
}

export interface TriggerSessionSection {
    /** False: the trigger form leaves its Session part out. */
    available: boolean;
    title: string;
    description: string;
    body: ReactNode;
}

export function useTriggerSessionSection(input: TriggerSessionSectionInput): TriggerSessionSection {
    void input;
    return { available: false, title: '', description: '', body: null };
}

// ── A session that is a room ────────────────────────────────────────────────

export interface SessionRoomUiInput {
    agentId: string;
    sessionId: string;
    projectId?: string;
    agentName: string;
    /** The session carries room fields (`scopeKind`). */
    isRoom: boolean;
    /** Changes whenever the session moved on (new events, a new status, new messages): the room reloads. */
    activityKey: string;
    /** The session's agent is working (here or anywhere else). */
    working: boolean;
    /** This page is streaming a turn right now. */
    liveActive: boolean;
    /** The session came in through another surface: no messages from this page unless the room's rule lets them in. */
    readOnly: boolean;
    /** The composer's text, and how to clear it once it was queued. */
    input: string;
    setInput: (next: string) => void;
    /**
     * The runtime context the page's editor holds (`runtime_context` of its turns): a queued message carries it, so the
     * run that answers it runs as the page's own turn would. The server stamps who sent it and the surface.
     */
    runtimeContext?: Record<string, unknown>;
    /** A message was queued: the page refreshes what it shows of the session. */
    onQueued?: () => void;
}

export interface SessionRoomUi {
    /**
     * The session is a room and the module is on: its own rule decides who writes, not where it came in. False =
     * an ordinary session, even when it still carries room fields.
     */
    active: boolean;
    /** The viewer may read but not write (a viewer, or a closed room). */
    locked: boolean;
    /** While the agent works the composer stays open and what is sent waits for the agent. */
    queueMode: boolean;
    /** The composer's placeholder while locked or in queue mode; null = the page's own. */
    placeholder: string | null;
    /** Sends the composer's text as a waiting message (queue mode). */
    queue: () => Promise<void>;
    queueing: boolean;
    /** Label of the queue-mode send button. */
    sendQueueLabel: string;
    /**
     * A chat request answered 202 (the room's agent was already working elsewhere): the message now waits. True when
     * it was handled here; the page then restores its composer and transcript.
     */
    takeQueuedResponse: (response: Response) => Promise<boolean>;
    /** The viewer's own waiting messages, shown above the composer. */
    strip: ReactNode;
    /** The side panel tab of the room (people, routes, waiting messages), opened first; null = no tab. */
    tab: { value: string; label: ReactNode; count: number; panel: ReactNode } | null;
    /** Dialogs the room opens (invite). */
    overlays: ReactNode;
}

const NO_ROOM_UI: SessionRoomUi = {
    active: false,
    locked: false,
    queueMode: false,
    placeholder: null,
    queue: async () => undefined,
    queueing: false,
    sendQueueLabel: '',
    takeQueuedResponse: async () => false,
    strip: null,
    tab: null,
    overlays: null,
};

export function useSessionRoomUi(input: SessionRoomUiInput): SessionRoomUi {
    void input;
    return NO_ROOM_UI;
}
