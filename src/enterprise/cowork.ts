/**
 * Cowork seam — COMMUNITY (open-source) edition.
 *
 * Cowork (module `cowork`, src/modules/cowork) lets the agents a person talks to work on that person's own device (a
 * computer running the Cognipeer app): list, search and read files in the folders the person shared, send a file from
 * the device into the conversation, save a conversation file to the device, write a text file, and run a command or a
 * short script in a sandbox there. The agent runs on the server like any other; the device only executes the call it
 * is sent over its Device Center connection and answers.
 *
 * Who decides what (each layer only narrows, and no layer opens what another closed):
 *   - the agent DECLARES the operation groups it uses (`config.cowork`: on, and `tools.read` / `write` / `shell`, each
 *     named explicitly): a request, never a permission;
 *   - the portal the conversation is in: its limits (a switch, the groups any agent may have, Strict or Standard
 *     approvals, the longest command) and one row per agent (on unless an administrator turns it off; it may narrow
 *     the groups and turn Isolated off);
 *   - the workspace: the `cowork` service (licence), and internal accounts only (an external account never);
 *   - the person, on their device: the folders, commands, which agents.
 *
 * Contract:
 *   - Nothing is registered in the community edition: `getCoworkHost()` answers null and an agent's Cowork setting is
 *     ignored (no tools, no prompt).
 *   - The module calls `registerCoworkHost(...)` once at load, from `registry.ts`. This is a separate community file
 *     (NOT replaced by the overlay), so the `registry.ts` seam shape and SEAM_CONTRACT_VERSION do not change.
 *   - Whether this run may use the person's device at all is the host's job (`buildRunTools`, `availability`).
 *   - The tool names, how their approvals behave and what "remember" stores (below) are part of the contract: the
 *     approval gates and the resolution of a pending request read them without the module.
 *
 * Leaf module on purpose: type imports only, so the registry can import it at load time without a cycle, and client
 * components can import its constants. Never read the registered value at module scope: resolve it at call time.
 */
import type { createTool as CreateSdkTool, ToolInterface as AgentSdkToolInterface } from '@cognipeer/agent-sdk';
import type { DatabaseProvider } from '@/lib/database/provider/contract';
import type {
    IAgentConfig,
    IAgentConversation,
    IAgentCoworkConfig,
    IAgentMessageAttachment,
    IAgentOwner,
    IAgentToolBinding,
} from '@/lib/database/provider/types.domain';
import type { TraceToolDefinition } from '@/lib/services/tracingToolDefinitions';

/** The tools that only read what the person shared: listing, searching and reading files. */
export const COWORK_READ_TOOL_NAMES = ['cowork_list_files', 'cowork_search_files', 'cowork_read_file'] as const;

/** Every Cowork tool. */
export const COWORK_TOOL_NAMES = [
    ...COWORK_READ_TOOL_NAMES,
    // A file from the device into the conversation (it leaves the device).
    'cowork_send_file',
    // A conversation file onto the device, and a text file the agent writes.
    'cowork_save_file',
    'cowork_write_file',
    // A command or a short script in the device's sandbox.
    'cowork_exec',
    'cowork_run_code',
] as const;

export type CoworkToolName = (typeof COWORK_TOOL_NAMES)[number];

export function isCoworkToolName(name: unknown): name is CoworkToolName {
    return typeof name === 'string' && (COWORK_TOOL_NAMES as readonly string[]).includes(name);
}

/** The operation groups: `read` (list, search, read, send to the chat), `write` (save to the device, write a file), `shell` (commands and code). */
export const COWORK_GROUPS = ['read', 'write', 'shell'] as const;
export type CoworkGroup = (typeof COWORK_GROUPS)[number];

/**
 * What the agent editor checks when Cowork is turned on: reading and writing, not commands. The editor stores the
 * boxes as they are; nothing is implied from a missing one (see {@link coworkDeclaredGroups}).
 */
export const COWORK_AGENT_ENABLE_PRESET: Readonly<Record<CoworkGroup, boolean>> = Object.freeze({ read: true, write: true, shell: false });

/** The groups an agent declares: Cowork on, and exactly the groups its config names `true`. */
export function coworkDeclaredGroups(config: IAgentCoworkConfig | null | undefined): CoworkGroup[] {
    if (config?.enabled !== true) return [];
    return COWORK_GROUPS.filter((group) => config.tools?.[group] === true);
}

// ── internet for the agent's commands ────────────────────────────────────

/**
 * Where the agent's commands may connect (`config.cowork.network.scope`): `restricted`, the package sources of
 * {@link COWORK_RESTRICTED_HOSTS}; `list`, the sites of one of the workspace's Cowork internet lists; `all`, any public
 * site. Whatever the scope, the device connects them through a proxy of its own (HTTPS only, never a local address),
 * and its person can turn internet off for commands there.
 */
export const COWORK_NETWORK_SCOPES = ['restricted', 'list', 'all'] as const;
export type CoworkNetworkScope = (typeof COWORK_NETWORK_SCOPES)[number];

/**
 * The sites `restricted` reaches: the Python package index, to install a package into the conversation's folder. Not
 * npm's registry: it takes a publish on the same host it serves downloads from.
 */
export const COWORK_RESTRICTED_HOSTS: readonly string[] = Object.freeze(['pypi.org', 'files.pythonhosted.org']);

/** What the agent asks for its commands' internet: a scope (and the list it names). */
export interface CoworkNetworkChoice {
    scope: CoworkNetworkScope;
    /** With `scope: 'list'`. */
    listId?: string;
}

/**
 * The agent's choice for its commands' internet, read leniently: null (no internet) unless the agent uses Cowork with the
 * commands group and turned internet on. An unknown scope reads as `restricted`; a list scope without a list is null.
 */
export function coworkNetworkChoice(config: IAgentCoworkConfig | null | undefined): CoworkNetworkChoice | null {
    if (!coworkDeclaredGroups(config).includes('shell')) return null;
    const network = config?.network;
    if (!network || network.enabled !== true) return null;
    const scope: CoworkNetworkScope = (COWORK_NETWORK_SCOPES as readonly string[]).includes(network.scope as string)
        ? network.scope as CoworkNetworkScope
        : 'restricted';
    if (scope !== 'list') return { scope };
    return typeof network.listId === 'string' && network.listId ? { scope, listId: network.listId } : null;
}

/**
 * A Cowork call runs on the device of the person the turn ran for: only that person may approve it, whatever the
 * agent's "who can approve" setting says.
 */
export const COWORK_OWNER_ONLY_MESSAGE = 'Only the person whose device runs this Cowork call can approve it.';

/** A Cowork call is approved as it was asked (the approval is bound to its arguments): it cannot be edited. */
export const COWORK_EDITED_ARGS_MESSAGE = 'A Cowork call is approved exactly as it was asked: its arguments cannot be changed. Deny it and ask the agent again instead.';

/** How long a Cowork approval waits for its answer. */
export const COWORK_APPROVAL_TIMEOUT_MINUTES = 10;

// ── "remember for this chat" on a read ───────────────────────────────────

/** How long a remembered folder lets reads in it go ahead without asking. */
export const COWORK_REMEMBER_MINUTES = 30;
/** Where the remembered folders are kept: the conversation's metadata (`IAgentConversation.metadata`). */
export const COWORK_REMEMBERED_FIELD = 'coworkRemembered';
/** The most folders one conversation remembers (the oldest goes first). */
export const COWORK_REMEMBERED_MAX = 20;

/** One remembered folder: reads at or under `prefix` go ahead without asking until `until` (ISO time). */
export interface CoworkRememberedFolder {
    prefix: string;
    until: string;
}

/**
 * Whether "remember for this chat" may be offered and stored for the tool: only the reading tools. What is stored is
 * the folder of the call, for {@link COWORK_REMEMBER_MINUTES} ({@link coworkRememberEntry}); a write, a transfer or a
 * command is never remembered.
 */
export function coworkToolMayBeRemembered(name: unknown): boolean {
    return typeof name === 'string' && (COWORK_READ_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * A path as remembered folders compare it: `/abs/…`, `~/…`, or `./…` for a path inside the conversation's own folder
 * (a relative one). Null for anything unusual (a `..` or `.` segment, a backslash, a control character).
 */
function pathKey(path: unknown): string | null {
    if (typeof path !== 'string') return null;
    let value = path.trim();
    if (value.length === 0 || value.length > 1024 || /[\u0000-\u001f\u007f\\]/.test(value)) return null;
    value = value.replace(/\/{2,}/g, '/');
    const absolute = value.startsWith('/') || value === '~' || value.startsWith('~/');
    if (!absolute) value = `./${value.replace(/^(\.\/)+/, '')}`;
    const segments = value.split('/').slice(1);
    if (segments.some((segment) => segment === '.' || segment === '..')) return null;
    return value;
}

function folderKey(key: string): string {
    return key.endsWith('/') ? key : `${key}/`;
}

/**
 * The folder a read call works in, as remembered folders compare it (ending in `/`): the folder listed or searched,
 * or the folder of the file read. Null when the call is not a read, names no folder, or is a content search (never
 * remembered: it reads inside every file it looks at).
 */
export function coworkCallFolder(toolName: unknown, args: unknown): string | null {
    if (!coworkToolMayBeRemembered(toolName)) return null;
    const a = args && typeof args === 'object' ? args as Record<string, unknown> : {};
    const key = pathKey(a.path);
    if (!key) return null;
    if (toolName === 'cowork_search_files' && a.content === true) return null;
    if (toolName === 'cowork_read_file') return key.slice(0, key.lastIndexOf('/') + 1);
    return folderKey(key);
}

/** Too broad to remember: the file system's root, the home folder, `/Users/<name>/`-like folders. */
function tooBroad(prefix: string): boolean {
    const segments = prefix.split('/').filter(Boolean);
    if (prefix.startsWith('./')) return false;
    if (prefix.startsWith('~')) return segments.length < 2;
    return segments.length < 3;
}

/**
 * What "remember" stores for an approved read: its folder, for {@link COWORK_REMEMBER_MINUTES}. Null when the call
 * cannot be remembered: not a read, a content search, no folder, or a folder too broad to stand for "one folder".
 */
export function coworkRememberEntry(toolName: unknown, args: unknown, now: Date): CoworkRememberedFolder | null {
    const prefix = coworkCallFolder(toolName, args);
    if (!prefix || tooBroad(prefix)) return null;
    return { prefix, until: new Date(now.getTime() + COWORK_REMEMBER_MINUTES * 60_000).toISOString() };
}

/** The conversation's remembered folders still in force at `now` (newest last, at most {@link COWORK_REMEMBERED_MAX}). */
export function coworkRememberedFolders(metadata: Record<string, unknown> | null | undefined, now: Date): CoworkRememberedFolder[] {
    const raw = metadata?.[COWORK_REMEMBERED_FIELD];
    if (!Array.isArray(raw)) return [];
    const out: CoworkRememberedFolder[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const { prefix, until } = item as Record<string, unknown>;
        if (typeof prefix !== 'string' || typeof until !== 'string') continue;
        const ends = Date.parse(until);
        if (!Number.isFinite(ends) || ends <= now.getTime() || tooBroad(prefix) || !pathKey(prefix)) continue;
        // Folder keys end with '/': a stored prefix without it would also cover its siblings (`/a/Docs` → `/a/Docs-x`).
        out.push({ prefix: prefix.endsWith('/') ? prefix : `${prefix}/`, until });
    }
    return out.slice(-COWORK_REMEMBERED_MAX);
}

// ── the agent's external connections ─────────────────────────────────────

/**
 * What the agent can send data out with besides Cowork, as the editor lists it ("External connections") and the portal
 * row compares it: its tools (MCP servers, web search, the other bound tools), its sub-agents, its callback address,
 * the tools of the page that embeds a portal, its sandbox and its models. Its prompt is not part of it.
 */
export interface CoworkExternalConnections {
    webSearch: boolean;
    mcpServers: number;
    /** Bound tools other than web search and MCP servers (connectors, flows, browser, …). */
    otherTools: number;
    subagents: number;
    callback: boolean;
    clientTools: number;
    sandbox: boolean;
    models: string[];
}

/** The parts of an agent's config its external connections are read from (any config shape that has them). */
export type CoworkConnectionsSource = Partial<Pick<
    IAgentConfig,
    'toolBindings' | 'subagents' | 'backgroundSubagents' | 'callback' | 'clientTools' | 'sandbox' | 'modelKey' | 'additionalModels'
>>;

export function coworkExternalConnections(config: CoworkConnectionsSource | null | undefined): CoworkExternalConnections {
    const bindings = Array.isArray(config?.toolBindings) ? config.toolBindings : [];
    const webSearch = bindings.some((binding) => binding?.source === 'system' && binding.sourceKey === 'web_search');
    const mcpServers = bindings.filter((binding) => binding?.source === 'mcp').length;
    const subagents = (Array.isArray(config?.subagents) ? config.subagents.length : 0) + (config?.backgroundSubagents?.enabled === true ? 1 : 0);
    const models = [config?.modelKey, ...(Array.isArray(config?.additionalModels) ? config.additionalModels.map((model) => model?.modelKey) : [])]
        .filter((key): key is string => typeof key === 'string' && key.length > 0);
    return {
        webSearch,
        mcpServers,
        otherTools: bindings.length - mcpServers - (webSearch ? 1 : 0),
        subagents,
        callback: typeof config?.callback?.url === 'string' && config.callback.url.trim().length > 0,
        clientTools: Array.isArray(config?.clientTools) ? config.clientTools.length : 0,
        sandbox: config?.sandbox?.enabled === true,
        models: [...new Set(models)],
    };
}

/**
 * The agent's external connections as one canonical text, in detail (which tools, which sub-agents, which address):
 * the module keeps a digest of it on a portal row that turned Isolated off, and any change shows there.
 */
function bindingKeys(bindings: unknown): string[] {
    return (Array.isArray(bindings) ? bindings as Array<Partial<IAgentToolBinding> | null | undefined> : [])
        .map((binding) => `${String(binding?.source)}:${String(binding?.sourceKey)}:${[...(Array.isArray(binding?.toolNames) ? binding.toolNames : [])].map(String).sort().join(',')}`)
        .sort();
}

export function coworkConnectionsCanonical(config: CoworkConnectionsSource | null | undefined): string {
    const bindings = bindingKeys(config?.toolBindings);
    // An inline sub-agent brings its own tools.
    const subagents = (Array.isArray(config?.subagents) ? config.subagents : [])
        .map((sub) => `${String(sub?.kind)}:${String(sub?.name)}:${String(sub?.agentKey ?? '')}:${String(sub?.modelKey ?? '')}:${bindingKeys(sub?.toolBindings).join(';')}`)
        .sort();
    const clientTools = (Array.isArray(config?.clientTools) ? config.clientTools : []).map((tool) => String(tool?.name)).sort();
    return JSON.stringify({
        bindings,
        subagents,
        background: config?.backgroundSubagents?.enabled === true,
        callback: typeof config?.callback?.url === 'string' ? config.callback.url.trim() : '',
        clientTools,
        sandbox: config?.sandbox?.enabled === true,
        models: coworkExternalConnections(config).models.slice().sort(),
    });
}

// ── whether Cowork is available, and why not ─────────────────────────────

/**
 * The gate that stops Cowork for a person, an agent and a portal, in the order they are checked:
 *   - `package_off`: the workspace's package has no Cowork (the `cowork` service);
 *   - `external_account`: the person has an external account (never Cowork);
 *   - `not_interactive`: not the person's own live chat in a portal (a schedule, a channel, a room, an embedded portal…);
 *   - `agent_off`: the agent does not use Cowork (or it is a person's own agent, which cannot yet);
 *   - `portal_off`: Cowork is switched off in the portal;
 *   - `row_off`: the agent's row in the portal is off, or the agent is no longer in the portal;
 *   - `no_groups`: what the agent declares, the portal allows and the row approved have nothing in common (or the device);
 *   - `device_offline`: the person has no device online;
 *   - `device_off` / `device_paused`: Cowork is off, or paused, on the device for this account;
 *   - `not_consented`: the person did not allow this agent on the device (in a scheduled run: did not allow it yet);
 *   - `scheduled_off`: a scheduled run (a reminder's turn), and the device does not allow scheduled runs;
 *   - `folder_unavailable`: the conversation is limited to one shared folder that the device no longer shares, or the
 *     device cannot keep a call to one folder (an older app).
 */
export const COWORK_UNAVAILABLE_REASONS = [
    'package_off',
    'external_account',
    'not_interactive',
    'agent_off',
    'portal_off',
    'row_off',
    'no_groups',
    'device_offline',
    'device_off',
    'device_paused',
    'not_consented',
    'scheduled_off',
    'folder_unavailable',
] as const;
export type CoworkUnavailableReason = (typeof COWORK_UNAVAILABLE_REASONS)[number];

/**
 * What the person (and the model) is told about a reason: only what they can act on, never the administrator's
 * detail. `not_allowed`: ask the administrator; `device_offline`: open Cognipeer on the device; `paused`: Cowork is
 * off or paused on the device; `device_settings`: the person's own Cowork settings on the device do not allow this
 * agent, or none of what it would do (they change that on the device); `unavailable`: not in this kind of conversation.
 */
export type CoworkReasonClass = 'not_allowed' | 'device_offline' | 'paused' | 'device_settings' | 'unavailable';

/**
 * `deviceChecked`: the person's device was found and its settings read. A `no_groups` then comes from those settings
 * (what the device allows left nothing of what the portal and the agent's row gave), not from the administrator's.
 */
export function coworkReasonClass(reason: CoworkUnavailableReason, deviceChecked = false): CoworkReasonClass {
    if (reason === 'device_offline') return 'device_offline';
    if (reason === 'device_off' || reason === 'device_paused') return 'paused';
    if (reason === 'not_consented' || reason === 'scheduled_off' || reason === 'folder_unavailable' || (reason === 'no_groups' && deviceChecked)) return 'device_settings';
    if (reason === 'not_interactive') return 'unavailable';
    return 'not_allowed';
}

export interface CoworkAvailabilityInput {
    tenantId: string;
    tenantDbName: string;
    projectId: string;
    portalId: string;
    agentId: string;
    agentKey: string;
    userId: string;
    /** The person's own live chat in the portal (default true). False: answers `not_interactive`. */
    interactive?: boolean;
    /** The conversation asked about: its choice of device (if any) decides which device is looked up. */
    conversationId?: string;
    /** Also list the person's devices (`CoworkAvailability.devices`). */
    withDevices?: boolean;
}

export interface CoworkAvailability {
    available: boolean;
    reason?: CoworkUnavailableReason;
    reasonClass?: CoworkReasonClass;
    /**
     * The device the conversation's next Cowork call would use: the one the person chose for it (also when it is not
     * connected: `device_offline`), else the automatic pick once one is found.
     */
    device?: { id?: string; name: string; platform: string };
    /** The groups the person would get (when available). */
    groups?: CoworkGroup[];
    /** `chosen`: the conversation has a stored choice of device; `auto` (or absent): the newest connected one. */
    deviceChoice?: 'auto' | 'chosen';
    /** The person's own devices with Cowork set up (asked for with `withDevices`), online first, then by last seen. */
    devices?: CoworkDeviceChoiceOption[];
    /**
     * The folders the device in `device` shares, to limit the conversation to one (asked for with `withDevices`): only
     * while that device is connected and can keep a call to one folder.
     */
    folders?: CoworkFolderOption[];
    /** The one shared folder the conversation is limited to, also when the device no longer shares it; absent: all. */
    folder?: { path: string; name: string };
    /**
     * With `device_offline`: the person has no device with Cowork set up in this workspace yet (the app on their Mac
     * has not connected for it), rather than one that is not connected now.
     */
    noDevice?: boolean;
}

/** One shared folder of a device as the chat's menu lists it. */
export interface CoworkFolderOption {
    /** The path as the device reports it: what a choice names. */
    path: string;
    /** As the device shows it (Finder's "Belgeler"), else the path's last part. */
    name: string;
    writable: boolean;
    /** The folder the conversation is limited to. */
    current: boolean;
}

/** One of the person's devices as the chat's device menu lists it: no settings, no paths. */
export interface CoworkDeviceChoiceOption {
    id: string;
    name: string;
    platform: string;
    online: boolean;
    /** ISO time, null when never seen. */
    lastSeenAt: string | null;
    /** The device `CoworkAvailability.device` names. */
    current: boolean;
}

export interface CoworkSetDeviceInput {
    tenantId: string;
    tenantDbName: string;
    projectId: string;
    portalId: string;
    agentId: string;
    agentKey: string;
    userId: string;
    conversationId: string;
    /** One of the person's Cowork devices; null clears the choice (automatic). */
    deviceId: string | null;
    /**
     * One folder that device shares now (its path as the device reports it), to limit the conversation to; null or
     * absent: every folder it shares. Only with a device: a folder belongs to the device it was chosen on.
     */
    folder?: string | null;
}

/**
 * `invalid_device`: not one of the person's own Cowork devices. `invalid_folder`: a folder without a device, or one the
 * device does not share now (or a device that is not connected, or cannot keep a call to one folder).
 */
export type CoworkSetDeviceResult = { ok: true } | { ok: false; reason: 'invalid_device' | 'invalid_folder' | 'unavailable' };

// ── the run's tools ──────────────────────────────────────────────────────

/** What the run the tools are built for is, as far as the host decides whether the person's device may be used. */
export interface CoworkRunFacts {
    /** No interactive person on the run (a trigger, a schedule, an evaluation, an OpenAI-shaped client). */
    unattended: boolean;
    /** False when a paused turn has nowhere to wait (a stateless call): an approval could never be answered. */
    canPause: boolean;
    /** `AgentRuntimeContext.source` of the turn (`portal`, `playground`, `api`, `messaging`, …). */
    source?: string;
    /**
     * The portal serving the turn (`AgentRuntimeContext.metadata.portalId`, stamped by the portal backend). Its Cowork
     * settings apply, and only when it is the portal the conversation belongs to; a turn with none gets no Cowork tools.
     */
    portalId?: string;
    /** The portal is embedded in a host page: the person is the host's user. */
    embedded: boolean;
    /** A reminder woke the turn (nobody wrote it). */
    wake: boolean;
    /**
     * With `wake`: the portal the reminder was set in, by its person's own turn there (never an embedded one), as the
     * server recorded it when the reminder was set. Such a turn may read the person's device with nobody in the chat,
     * when the device allows scheduled runs. Absent: the reminder was set anywhere else, and its turn gets no Cowork.
     */
    reminderPortalId?: string;
}

export interface CoworkRunToolsInput {
    db: DatabaseProvider;
    tenantDbName: string;
    tenantId: string;
    projectId: string;
    agentKey: string;
    /** The agent's record id: its row in the portal is kept under it (never its key), and it travels with every call. */
    agentId?: string;
    /** The agent's owner when it is not a shared agent of the project (`IAgent.owner`): a person's own agent gets no Cowork. */
    agentOwner?: IAgentOwner;
    /** The agent's config of this turn: what it declares (`cowork`), its external connections, where its files go. */
    config: IAgentConfig;
    /** The context window of the turn's model, when its record says: what the device returns is sized to fit it. */
    modelContextTokens?: number;
    /** The person the run is for: only their own device is used. */
    userId: string;
    /** The session: files from the device land among its files. */
    conversation: IAgentConversation;
    /** Who the files the device sends are stored as (the authenticated principal). */
    actorId: string;
    tokenId?: string;
    run: CoworkRunFacts;
    createToolFn: typeof CreateSdkTool;
    zod: typeof import('zod').z;
    /** The run's tool guardrails. What the SDK passes after the arguments (the call's context) reaches `execute` unchanged. */
    guard: {
        protect<A extends Record<string, unknown>, R>(
            spec: { name: string; requestedName: string },
            execute: (safeArgs: A, ...rest: unknown[]) => Promise<R>,
        ): (args: A, ...rest: unknown[]) => Promise<R | string>;
    };
}

/** A pending action as the run opened it (`IAgentPendingAction`), as far as Cowork reads it. */
export interface CoworkPendingActionRef {
    kind?: string;
    toolCallId?: string;
    toolName?: string;
    args?: unknown;
}

export interface CoworkRunTools {
    /** Empty when the agent declares Cowork but this run may not use it: then `prompt` is a short note saying so. */
    tools: AgentSdkToolInterface[];
    definitions: TraceToolDefinition[];
    /** Appended to the system prompt: which device, which folders, what the sandbox allows (or why there are no tools). */
    prompt: string;
    /**
     * The person's device every call of `tools` runs on (its id and the name the person sees), when `tools` is not empty:
     * shown on the call while it runs ("Running on <name>"), and kept with each Cowork step of the answer whose call
     * `wasDispatched`.
     */
    device?: { id: string; name: string };
    /**
     * Whether this run sent the call (by its tool call id) to the device. A call refused before it ran (an approval
     * denied, an approval rule or a guardrail) never was: its step names no device.
     */
    wasDispatched?(callId: string): boolean;
    /**
     * Whether the conversation is isolated once data from the device enters it (the agent's tools that can send data
     * out are then off in it). True unless the agent's row in the portal turned Isolated off AND the agent's external
     * connections are still the ones an administrator approved. Read it only when `tools` is not empty.
     */
    isolated: boolean;
    /** After the turn: the files the device sent this turn, stored as conversation files, to ride on the answer. */
    collectOutputs(): Promise<{ attachments: IAgentMessageAttachment[]; warnings: string[] }>;
    /**
     * After the run paused: binds each Cowork approval the pause opened to the device, the policy generation and the
     * call's arguments, so the approved call runs only on them. Never throws.
     */
    notePendingApprovals(actions: ReadonlyArray<CoworkPendingActionRef>): Promise<void>;
}

export interface CoworkHost {
    /** The run's Cowork tools and prompt; null when the agent does not use Cowork or nothing is to be said. */
    buildRunTools(input: CoworkRunToolsInput): Promise<CoworkRunTools | null>;
    /** Whether this person may use Cowork with this agent in this portal now, and if not, the first gate that stops it. */
    availability(input: CoworkAvailabilityInput): Promise<CoworkAvailability>;
    /**
     * Stores (null clears) which of the person's devices the conversation's Cowork calls go to. The caller has checked
     * that the conversation is the person's own with this agent in this portal.
     */
    setDeviceChoice(input: CoworkSetDeviceInput): Promise<CoworkSetDeviceResult>;
    /** The agent was deleted: its Cowork rows in every portal go with it. Never throws. */
    forgetAgent(input: { tenantDbName: string; agentId: string }): Promise<void>;
    /** The portal was saved: the rows of agents no longer in it go. Never throws. */
    prunePortal(input: { tenantDbName: string; portalId: string }): Promise<void>;
}

let host: CoworkHost | null = null;

export function registerCoworkHost(next: CoworkHost): void {
    host = next;
}

export function getCoworkHost(): CoworkHost | null {
    return host;
}
