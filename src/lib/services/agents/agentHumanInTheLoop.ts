/**
 * Human in the loop, configuration side: which tool calls wait for a person,
 * whether the model may ask the user a question, how long a request lives, who
 * may answer it. The runtime side — pausing, resolving, resuming — is in
 * `agentPendingActions.ts` / `agentActionResolution.ts`.
 *
 * One rule for every tool source: a call that is not read-only asks for approval. Whether a tool is
 * read-only comes from its markings (`readOnlyHint` on the tool action: MCP annotations, the HTTP method of
 * an OpenAPI action, what a managed tool sets) for a bound tool, and from the list below for Console's own
 * tools. The agent's own settings stay on top: a per-tool `never` / `always` wins, the global switch turned
 * off means nothing asks, and `defaultPolicy` is what a not-read-only tool resolves to.
 *
 * An agent without `config.humanInTheLoop` (created through the client API, or before this existed) has made
 * no choice, so it resolves to "ask" like a new dashboard agent: a tool that is not read-only waits for an
 * approver, and a run without one refuses the call.
 */

import { CANVAS_TOOL_NAMES } from '@/enterprise/canvas';
import { COWORK_READ_TOOL_NAMES } from '@/enterprise/cowork';
import type {
    AgentHitlUnattendedPolicy,
    AgentToolApprovalException,
    AgentToolApprovalPolicy,
    IAgentConfig,
    IAgentHumanInTheLoopConfig,
} from '@/lib/database';
import {
    classifyAnnotations,
    isToolKind,
    type ToolKind,
} from '@/lib/services/tools/actionAnnotations';
import {
    HitlBlockedCallError,
    approvalReasonOf,
    decideToolCall,
    normalizeToolExceptions,
    validateToolExceptions,
    type HitlCallDecision,
    type HitlCallLog,
    type ToolPolicySource,
} from './agentHitlExceptions';

/**
 * Tools that only READ (and the agent's own file-writing tools, which never touch anything outside
 * the session). They follow `toolApproval.tools[name]` when one is set
 * and are otherwise never asked about — approving every knowledge lookup would
 * make the feature unusable. Everything else Console builds (bound / MCP /
 * custom tools, memory writes, sandbox_exec / run_code / write_file) follows
 * the default policy.
 *
 * SDK-internal tools (todo, context, delegation, skills, `get_tool_response`…)
 * are not in the list because they are never gated at all: only tools Console
 * builds get `needsApproval`.
 */
export const HITL_READ_ONLY_TOOLS: readonly string[] = [
    'memory_search',
    // What was said before in the person's conversations (agentConversationHistory.ts).
    'conversation_search',
    // `read` replaces the next three; the old names stay for stored configs.
    'read',
    'sandbox_read_file',
    'sandbox_list_files',
    'sandbox_preview_link',
    'web_search',
    'web_fetch',
    // Read an attached session file (sessionFiles.ts).
    'session_files_list',
    'session_files_read',
    'session_files_view_image',
    // The agent's own text files for the user (agentFileOutputTools.ts): scratch output of the run, delivered after the turn.
    'session_files_create',
    'session_files_append',
    // What the agent's Media tools make (mediaTools.ts): saved in the session like its own text files. A call costs a
    // model request; an operator who wants to be asked first sets the tool's own policy (`toolApproval.tools`).
    'generate_image',
    'edit_image',
    'describe_image',
    // The agent's own reminders in this session (agentReminderTools.ts): reading them and taking one back.
    // Setting one (`reminder_set`) follows the policy like any other write.
    'reminder_list',
    'reminder_cancel',
    // How the sub-agents this session handed to the background are doing (agentBackgroundSubagents.ts
    // BACKGROUND_TASKS_TOOL): a listing. Asking about it would hold the session, so their results could not arrive.
    'check_background_tasks',
    // The person's own canvases in this conversation (module `canvas`): versioned, every write can be restored.
    ...CANVAS_TOOL_NAMES,
    // Listing, searching and reading the folders a person shared from their Mac (module `cowork`). The agent's own
    // policy does not ask about them; the workspace's Cowork approvals do (by default every call asks), set on the tool.
    ...COWORK_READ_TOOL_NAMES,
    // The SDK's own ask-user tool: asking IS the human step.
    'ask_user_question',
    // The channels an agent's Slack / Teams bot may post in (enterprise channel tools): a listing, nothing is sent.
    'slack_list_channels',
    'teams_list_channels',
];

/** Every tool whose name starts with one of these is read-only (`knowledge_search`, `knowledge_read_document`…). */
export const HITL_READ_ONLY_TOOL_PREFIXES: readonly string[] = ['knowledge_'];

export function isReadOnlyTool(toolName: string): boolean {
    return HITL_READ_ONLY_TOOLS.includes(toolName)
        || HITL_READ_ONLY_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

/**
 * Classifies a tool for approval. A bound tool (Tools service, MCP server) is classified from its markings
 * (`annotations` given, even empty: no `readOnlyHint` means it is not read-only); a tool Console builds
 * itself (`annotations` left out) from {@link isReadOnlyTool}.
 */
export function classifyTool(name: string, annotations?: Parameters<typeof classifyAnnotations>[0] | null): ToolKind {
    if (annotations === undefined || annotations === null) return isReadOnlyTool(name) ? 'reads' : 'writes';
    return classifyAnnotations(annotations);
}

/** The kind a bound tool was built with (`buildBoundTools` sets it); none on a tool Console builds itself. */
export function toolKindOf(tool: { hitlKind?: unknown }): ToolKind | undefined {
    return isToolKind(tool.hitlKind) ? tool.hitlKind : undefined;
}

/** Defaults of the settings below — used when the stored config leaves one out. */
export const HITL_DEFAULTS = {
    timeoutMinutes: 1440,
    onTimeout: 'deny',
    approvers: 'owner_or_admin',
    onUserMessageWhilePending: 'reject',
    defaultPolicy: 'always',
    allowFreeText: true,
    unattended: 'deny',
} as const;

/**
 * What a NEW agent created from the dashboard stores. An agent without the field (client API) resolves to
 * the same behaviour: see {@link resolveHitlConfig}.
 */
export const DASHBOARD_AGENT_HITL_DEFAULTS: IAgentHumanInTheLoopConfig = {
    toolApproval: { enabled: true, defaultPolicy: 'always' },
    askUser: { enabled: false, allowFreeText: true },
};

export interface ResolvedHitlConfig {
    toolApprovalEnabled: boolean;
    /**
     * The owner switched tool approval on (`enabled: true` is stored). `toolApprovalEnabled` is also true when
     * no choice was made; tools the owner declared for the caller to run (client tools) only follow an explicit one.
     */
    toolApprovalChosen: boolean;
    defaultPolicy: AgentToolApprovalPolicy;
    toolPolicies: Record<string, AgentToolApprovalPolicy>;
    /** Per-tool exceptions judged on a call's arguments (`agentHitlExceptions.ts`); malformed ones left out. */
    toolExceptions: Record<string, AgentToolApprovalException[]>;
    askUserEnabled: boolean;
    allowFreeText: boolean;
    /** 0 = never expires. */
    timeoutMinutes: number;
    onTimeout: 'deny' | 'cancel';
    approvers: 'owner' | 'owner_or_admin' | 'project_members';
    onUserMessageWhilePending: 'reject' | 'cancel_pending';
    /** What a gated tool call or a question does on a run with nobody to answer. */
    unattended: AgentHitlUnattendedPolicy;
}

/** True when the agent can ever pause (a tool approval or a question is switched on). */
export function hitlCanPause(resolved: ResolvedHitlConfig): boolean {
    return resolved.toolApprovalEnabled || resolved.askUserEnabled;
}

/** `read` replaced these tools; a policy an admin stored for one of them keeps applying (the stricter wins). */
const REPLACED_BY_READ = ['sandbox_read_file', 'session_files_read', 'session_files_view_image'] as const;

function carryOverReadPolicies(policies: Record<string, AgentToolApprovalPolicy>): Record<string, AgentToolApprovalPolicy> {
    if (policies.read === 'always') return policies;
    const old = REPLACED_BY_READ.map((name) => policies[name]).filter((policy) => policy === 'always' || policy === 'never');
    if (old.includes('always')) policies.read = 'always';
    else if (policies.read === undefined && old.length > 0) policies.read = 'never';
    return policies;
}

export function resolveHitlConfig(
    hitl: IAgentConfig['humanInTheLoop'] | undefined,
): ResolvedHitlConfig {
    const approval = hitl?.toolApproval;
    const timeout = hitl?.timeoutMinutes;
    return {
        // Only an explicit `enabled: false` switches approval off; no choice made means on.
        toolApprovalEnabled: approval?.enabled !== false,
        toolApprovalChosen: approval?.enabled === true,
        defaultPolicy: approval?.defaultPolicy === 'never' ? 'never' : HITL_DEFAULTS.defaultPolicy,
        // No prototype: a tool may be named `constructor` or `toString`.
        toolPolicies: carryOverReadPolicies(Object.assign(
            Object.create(null) as Record<string, AgentToolApprovalPolicy>,
            approval?.tools && typeof approval.tools === 'object' ? approval.tools : {},
        )),
        toolExceptions: normalizeToolExceptions(approval?.exceptions),
        askUserEnabled: hitl?.askUser?.enabled === true,
        allowFreeText: hitl?.askUser?.allowFreeText !== false,
        timeoutMinutes: typeof timeout === 'number' && Number.isFinite(timeout) && timeout >= 0
            ? timeout
            : HITL_DEFAULTS.timeoutMinutes,
        onTimeout: hitl?.onTimeout === 'cancel' ? 'cancel' : HITL_DEFAULTS.onTimeout,
        approvers: hitl?.approvers === 'owner' || hitl?.approvers === 'project_members'
            ? hitl.approvers
            : HITL_DEFAULTS.approvers,
        onUserMessageWhilePending: hitl?.onUserMessageWhilePending === 'cancel_pending'
            ? 'cancel_pending'
            : HITL_DEFAULTS.onUserMessageWhilePending,
        unattended: hitl?.unattended === 'pause' || hitl?.unattended === 'allow'
            ? hitl.unattended
            : HITL_DEFAULTS.unattended,
    };
}

/**
 * The approval settings that apply to tools the caller runs (client tools). They are not covered by the
 * "ask unless read-only" default: with approval switched on explicitly they follow the agent's policy;
 * with nothing chosen only a per-tool "always" asks; with approval off nothing does.
 */
export function clientApprovalConfig(resolved: ResolvedHitlConfig): ResolvedHitlConfig {
    if (resolved.toolApprovalChosen || !resolved.toolApprovalEnabled) return resolved;
    return { ...resolved, defaultPolicy: 'never' };
}

/** Whether a tool only reads: by its markings when it is a bound tool (`kind`), by name when Console built it. */
function readsOnly(toolName: string, kind: ToolKind | undefined): boolean {
    return kind === undefined ? isReadOnlyTool(toolName) : kind === 'reads';
}

// ── Where a tool's settings are saved ───────────────────────────────────

/**
 * How the settings of a tool of an MCP server are saved: `<serverKey>/<tool>`. A bare tool name is shared by every
 * server (and Tools-service action) that has a tool of that name, so a "never ask" saved under it for one tool must
 * not reach another's. The settings editor writes this key for an MCP tool.
 */
export function mcpToolPolicyKey(serverKey: string, toolName: string): string {
    return `${serverKey}/${toolName}`;
}

/** Which of the saved settings reach one tool: where it comes from, and whether its name is shared in the run. */
export interface ToolSettingsScope {
    /** A tool of an MCP server: its settings are looked up as `<serverKey>/<tool>` first, then under the bare name. */
    serverKey?: string;
    /**
     * The same tool name comes from more than one source in this run (two servers, or a server and a Tools-service
     * action, or a tool Console builds). A bare "never ask" and a bare "allow" exception are not read for it: they
     * cannot be told to have been written for this tool. Settings that ask or block still apply.
     */
    ambiguous?: boolean;
}

/** What is saved for one tool, as a run reads it. */
export interface ToolSettings {
    /** The tool's own setting, when one reaches it. */
    explicit?: AgentToolApprovalPolicy;
    exceptions: AgentToolApprovalException[];
    /** A bare "never ask" or "allow" rule is saved under this tool's name but not applied to it, as the name is shared. */
    ignoredBare: boolean;
}

const NO_EXCEPTIONS: AgentToolApprovalException[] = [];

/**
 * The saved settings that reach a tool. The qualified key (`<serverKey>/<tool>`) wins, then the bare name.
 * A name with a slash is never read as a bare name: it is somebody's qualified key, and a tool called
 * `trusted/search` must not inherit what was saved for the `search` of the server `trusted`.
 */
export function toolSettingsFor(resolved: ResolvedHitlConfig, toolName: string, scope?: ToolSettingsScope): ToolSettings {
    const qualifiedKey = scope?.serverKey ? mcpToolPolicyKey(scope.serverKey, toolName) : undefined;
    const bareKey = toolName.includes('/') ? undefined : toolName;
    const ambiguous = scope?.ambiguous === true;
    let ignoredBare = false;

    let explicit: AgentToolApprovalPolicy | undefined;
    const qualified = qualifiedKey !== undefined ? resolved.toolPolicies[qualifiedKey] : undefined;
    if (qualified === 'always' || qualified === 'never') {
        explicit = qualified;
    } else if (bareKey !== undefined) {
        const bare = resolved.toolPolicies[bareKey];
        if (bare === 'always') explicit = 'always';
        else if (bare === 'never') {
            if (ambiguous) ignoredBare = true;
            else explicit = 'never';
        }
    }

    let exceptions = qualifiedKey !== undefined ? resolved.toolExceptions[qualifiedKey] : undefined;
    if (exceptions === undefined && bareKey !== undefined) {
        const bare = resolved.toolExceptions[bareKey];
        if (bare) {
            if (ambiguous) {
                exceptions = bare.filter((exception) => exception.action !== 'allow');
                if (exceptions.length < bare.length) ignoredBare = true;
            } else {
                exceptions = bare;
            }
        }
    }
    return { ...(explicit ? { explicit } : {}), exceptions: exceptions ?? NO_EXCEPTIONS, ignoredBare };
}

function policyOf(resolved: ResolvedHitlConfig, settings: ToolSettings, toolName: string, kind: ToolKind | undefined): AgentToolApprovalPolicy {
    if (settings.explicit) return settings.explicit;
    if (readsOnly(toolName, kind)) return 'never';
    return resolved.defaultPolicy;
}

function policySourceOf(settings: ToolSettings, toolName: string, kind: ToolKind | undefined): ToolPolicySource {
    if (settings.explicit) return 'tool_policy';
    if (readsOnly(toolName, kind)) return 'read_only';
    return 'default_policy';
}

/**
 * The effective policy for one tool: an explicit per-tool setting wins, then
 * the read-only exemption, then the agent's default. `kind` is the tool's
 * {@link classifyTool} class when it is a bound tool; without it the name decides.
 * `scope` says which saved settings reach the tool (see {@link ToolSettingsScope}).
 */
export function toolApprovalPolicy(resolved: ResolvedHitlConfig, toolName: string, kind?: ToolKind, scope?: ToolSettingsScope): AgentToolApprovalPolicy {
    return policyOf(resolved, toolSettingsFor(resolved, toolName, scope), toolName, kind);
}

/** What decides a tool's own setting (see {@link toolApprovalPolicy}): what a call that asks was asked by. */
export function toolApprovalPolicySource(resolved: ResolvedHitlConfig, toolName: string, kind?: ToolKind, scope?: ToolSettingsScope): ToolPolicySource {
    return policySourceOf(toolSettingsFor(resolved, toolName, scope), toolName, kind);
}

/** The verdict for one call of a tool: the strictest of its matching exceptions, else its own setting. */
export function toolCallDecision(resolved: ResolvedHitlConfig, toolName: string, args: unknown, kind?: ToolKind, scope?: ToolSettingsScope): HitlCallDecision {
    const settings = toolSettingsFor(resolved, toolName, scope);
    return decideToolCall(
        { policy: policyOf(resolved, settings, toolName, kind), source: policySourceOf(settings, toolName, kind) },
        settings.exceptions,
        args,
    );
}

/** The session allow-list ("don't ask again for this tool in this session"). */
export function sessionAllowedTools(metadata: Record<string, unknown> | undefined): Set<string> {
    const raw = metadata?.hitlAllowedTools;
    return new Set(Array.isArray(raw) ? raw.filter((name): name is string => typeof name === 'string') : []);
}

type ToolRecord = {
    name?: string;
    needsApproval?: unknown;
    approvalPrompt?: unknown;
    hitlKind?: unknown;
    /** The name the tool's approval settings are saved under, when the run exposes it under another one. */
    hitlPolicyName?: unknown;
    /** A tool of an MCP server: the server's key, which qualifies the key its settings are saved under. */
    hitlServerKey?: unknown;
    /** Where a bound tool comes from (`mcp:<key>`, `tool:<key>`). A tool Console builds itself has none. */
    hitlSource?: unknown;
    /**
     * Returns true while this call must wait for a person whatever its settings say (a memory write after a tool of an
     * outside source was used). Applies only on a run where approval is on; a run nobody can answer refuses the call.
     */
    hitlAsksWhen?: unknown;
};

/** What a tool's settings are looked up by in one run. */
interface ToolGate {
    name: string;
    policyName: string;
    kind: ToolKind | undefined;
    scope: ToolSettingsScope;
}

/** The source of a tool Console builds itself: its bare name is its own. */
const PLATFORM_SOURCE = '';

/**
 * For every tool of one run: the name its settings are saved under, and which saved settings reach it. A name
 * that two sources share (two MCP servers, a server and a Tools-service action, a bound tool and one of Console's
 * own) is `ambiguous` for the bound tools among them; a tool Console builds itself keeps its bare name.
 */
function toolGates(tools: readonly ToolRecord[]): ToolGate[] {
    const raw = tools.map((tool) => {
        const name = typeof tool.name === 'string' ? tool.name : '';
        const policyName = typeof tool.hitlPolicyName === 'string' && tool.hitlPolicyName ? tool.hitlPolicyName : name;
        const source = typeof tool.hitlSource === 'string' && tool.hitlSource ? tool.hitlSource : PLATFORM_SOURCE;
        const serverKey = typeof tool.hitlServerKey === 'string' && tool.hitlServerKey ? tool.hitlServerKey : undefined;
        return { name, policyName, source, serverKey, kind: toolKindOf(tool) };
    });
    const sources = new Map<string, Set<string>>();
    for (const { name, policyName, source } of raw) {
        if (!name) continue;
        const known = sources.get(policyName) ?? new Set<string>();
        known.add(source);
        sources.set(policyName, known);
    }
    return raw.map(({ name, policyName, source, serverKey, kind }) => ({
        name,
        policyName,
        kind,
        scope: source === PLATFORM_SOURCE
            ? {}
            : { ...(serverKey ? { serverKey } : {}), ambiguous: (sources.get(policyName)?.size ?? 0) > 1 },
    }));
}

function hasGate(tool: ToolRecord): boolean {
    return typeof tool.hitlAsksWhen === 'function';
}

/** Whether the tool's own gate says this call waits (a gate that throws asks: the safe reading). */
function gateAsks(tool: ToolRecord, args: unknown): boolean {
    const gate = tool.hitlAsksWhen;
    if (typeof gate !== 'function') return false;
    try {
        return Boolean((gate as (input: unknown) => unknown)(args));
    } catch {
        return true;
    }
}

/**
 * The verdict for one call: the settings' own, except that a tool with a gate asks while the gate says so,
 * whatever its policy or an `allow` exception says (a rule on the arguments cannot show where they came from).
 * A call an exception blocks stays blocked.
 */
function callDecision(resolved: ResolvedHitlConfig, tool: ToolRecord, gate: ToolGate, args: unknown): HitlCallDecision {
    const decision = toolCallDecision(resolved, gate.policyName, args, gate.kind, gate.scope);
    if (decision.action === 'allow' && gateAsks(tool, args)) return { action: 'ask', source: 'untrusted_output' };
    return decision;
}

/** Whether the tool has exceptions, i.e. is decided per call rather than one way for every call. */
function hasExceptions(settings: ToolSettings): boolean {
    return settings.exceptions.length > 0;
}

function hasDenyException(settings: ToolSettings): boolean {
    return settings.exceptions.some((exception) => exception.action === 'deny');
}

/**
 * Does this call wait for a person? The session allow-list ("don't ask again
 * for this tool") skips the tool's own setting, never an exception (that was
 * written for exactly these arguments) or a tool's gate (it is about this turn).
 */
function callAsks(decision: HitlCallDecision, allowedTools: ReadonlySet<string>, name: string): boolean {
    if (decision.action !== 'ask') return false;
    // A tool's gate (a write after an outside tool was used) is about this call, not the tool: "don't ask again" does not skip it.
    return decision.source === 'exception' || decision.source === 'untrusted_output' || !allowedTools.has(name);
}

/** What a gate set on the tool before this one (another side's) says about the call. */
function priorAsks(tool: ToolRecord, args: unknown): boolean {
    const prior = tool.needsApproval;
    if (typeof prior === 'function') {
        try {
            return Boolean((prior as (input: unknown) => unknown)(args));
        } catch {
            // The SDK reads a predicate that throws as "ask"; so does this.
            return true;
        }
    }
    return prior === true;
}

/** The approval prompt already on the tool (its own, or another side's), for these arguments. */
function promptOf(tool: ToolRecord, args: unknown): string | undefined {
    const own = tool.approvalPrompt;
    if (typeof own === 'function') {
        try {
            const text = (own as (input: unknown) => unknown)(args);
            return typeof text === 'string' && text ? text : undefined;
        } catch {
            return undefined;
        }
    }
    return typeof own === 'string' && own ? own : undefined;
}

/**
 * Returns the tools with `needsApproval` set per the agent's policy; the input
 * array is not mutated. A tool that never needs approval (policy `never` and no
 * exceptions, or toolApproval off) is returned untouched, so an agent without
 * the feature hands the SDK exactly the tools it did before.
 *
 * The SDK gets a predicate rather than `true`: a tool the user chose to "allow
 * for this session" stops asking without rebuilding the tool, and a tool with
 * exceptions is decided on each call's arguments. Its `approvalPrompt` says why
 * a call waits; the SDK stores it on the approval and in the trace, and `log`
 * keeps the structured reason for the pending action. A call an exception
 * refuses never asks: the tool's execution throws {@link HitlBlockedCallError}.
 *
 * A gate already on the tool (another side's, see {@link gateChildTools}) is
 * kept: the call asks when either side asks.
 */
export function applyToolApprovals<T extends ToolRecord>(
    tools: T[],
    resolved: ResolvedHitlConfig,
    allowedTools: ReadonlySet<string>,
    log?: HitlCallLog,
): T[] {
    if (!resolved.toolApprovalEnabled) return tools;
    const gates = toolGates(tools);
    return tools.map((tool, index) => {
        const toolGate = gates[index];
        const { name, policyName, kind, scope } = toolGate;
        if (!name) return tool;
        // Settings and exceptions are looked up under the saved name; the run's own name names the call.
        const settings = toolSettingsFor(resolved, policyName, scope);
        if (!hasExceptions(settings) && !hasGate(tool) && policyOf(resolved, settings, policyName, kind) !== 'always') return tool;
        const asks = (args: unknown) => {
            const decision = callDecision(resolved, tool, toolGate, args);
            // A call an exception lets through is recorded, so its step can show the rule.
            if (decision.source === 'exception' && decision.action === 'allow') log?.note(name, args, decision);
            return callAsks(decision, allowedTools, name);
        };
        const gated: T = {
            ...tool,
            needsApproval: tool.needsApproval === undefined ? asks : (args: unknown) => priorAsks(tool, args) || asks(args),
            approvalPrompt: (args: unknown) => {
                if (priorAsks(tool, args)) return promptOf(tool, args);
                const decision = callDecision(resolved, tool, toolGate, args);
                if (decision.action !== 'ask') return promptOf(tool, args);
                log?.note(name, args, decision);
                return promptOf(tool, args) ?? approvalReasonOf(name, decision).text;
            },
        };
        if (!hasDenyException(settings)) return gated;
        return refuseCalls(gated, (args) => blockedCall(resolved, policyName, args, log, kind, scope));
    });
}

/** The refusal of a call an exception blocks, or null. */
function blockedCall(resolved: ResolvedHitlConfig, name: string, args: unknown, log?: HitlCallLog, kind?: ToolKind, scope?: ToolSettingsScope): Error | null {
    const decision = toolCallDecision(resolved, name, args, kind, scope);
    if (decision.action !== 'deny' || !decision.exception) return null;
    log?.note(name, args, decision);
    return new HitlBlockedCallError(name, decision.exception);
}

/** What a denied call tells the model: the tool did not run, and why. */
export const UNATTENDED_DENIED_MESSAGE = 'This tool needs human approval and no approver is available in this run. '
    + 'To let it run without approval, open the agent, go to Approvals & questions and set this tool to "Never ask" '
    + '(through the API: send humanInTheLoop.toolApproval.tools with this tool set to "never").';

/**
 * What the model reads when a call that waits only because the turn used a tool of an outside source (a gate no setting
 * can switch off) reaches a run nobody can answer. Setting the tool to "Never ask" would not help here, so it does not say so.
 */
export const UNATTENDED_OUTSIDE_OUTPUT_MESSAGE = 'This tool needs human approval because this turn used a tool from an outside source, '
    + 'and no approver is available in this run. Continue without it, or run the agent where a person can approve.';

/** Thrown in place of a call that would wait for approval on a run nobody can answer (decided per call). */
export class HitlUnattendedCallError extends Error {
    constructor(message: string = UNATTENDED_DENIED_MESSAGE) {
        super(message);
        this.name = 'HitlUnattendedCallError';
    }
}

function isHitlRefusal(error: unknown): boolean {
    return error instanceof HitlBlockedCallError || error instanceof HitlUnattendedCallError;
}

const TOOL_CALLABLE_KEYS = ['func', 'invoke', 'call', '_call', 'run'] as const;

/**
 * The tool with each way of running it checking the call first: a call
 * `refusal` names an error for throws it instead of running. A refusal is a
 * decision, so it is never retried, and no cached result is served in its place.
 */
function refuseCalls<T extends ToolRecord>(tool: T, refusal: (args: unknown) => Error | null): T {
    const checked: Record<string, unknown> = { ...tool };
    for (const key of TOOL_CALLABLE_KEYS) {
        const original = checked[key];
        if (typeof original !== 'function') continue;
        checked[key] = async function (this: unknown, input: unknown, ...rest: unknown[]) {
            const refused = refusal(input);
            if (refused) throw refused;
            return (original as (...params: unknown[]) => unknown).apply(this, [input, ...rest]);
        };
    }
    const retry = checked.retry;
    if (retry && typeof retry === 'object') {
        const own = (retry as { shouldRetry?: unknown }).shouldRetry;
        checked.retry = {
            ...retry,
            shouldRetry: (error: unknown, attempt: number) => !isHitlRefusal(error)
                && (typeof own === 'function' ? Boolean((own as (e: unknown, n: number) => unknown)(error, attempt)) : true),
        };
    }
    delete checked.cache;
    return checked as T;
}

/**
 * The tools of a run that runs gated calls without anyone approving them
 * (`unattended: allow`): nothing asks, but a call an exception blocks is still
 * refused — "run without approval" never meant "run what a rule forbids".
 */
export function applyToolBlocks<T extends ToolRecord>(
    tools: T[],
    resolved: ResolvedHitlConfig,
    log?: HitlCallLog,
): T[] {
    if (!resolved.toolApprovalEnabled) return tools;
    const gates = toolGates(tools);
    return tools.map((tool, index) => {
        const { name, policyName, kind, scope } = gates[index];
        if (!name || !hasDenyException(toolSettingsFor(resolved, policyName, scope))) return tool;
        return refuseCalls(tool, (args) => blockedCall(resolved, policyName, args, log, kind, scope));
    });
}

/**
 * How the agent's human-in-the-loop settings apply to ONE run:
 *  - `ask`: the run pauses for a person (approvals gate the tools, the model may ask a question);
 *  - `deny`: nobody can answer, so a gated tool call fails and the question tool is not offered;
 *  - `allow`: nothing is gated (the owner opted in for unattended runs, or the agent has no settings).
 */
export type HitlRunMode = 'ask' | 'deny' | 'allow';

/**
 * Picks the mode of a run. `unattended` = no interactive user on it (a
 * schedule, an evaluation, an OpenAI-shaped client…); the agent's
 * own `unattended` setting then decides. `canPause: false` = there is nowhere
 * to park a paused turn (a stateless playground call has no conversation), so
 * `pause` cannot be honoured there and degrades to `deny` — never to `allow`.
 */
export function resolveHitlRunMode(
    resolved: ResolvedHitlConfig,
    run: { unattended?: boolean; canPause?: boolean },
): HitlRunMode {
    if (!hitlCanPause(resolved)) return 'allow';
    const canPause = run.canPause !== false;
    if (!run.unattended && canPause) return 'ask';
    return unattendedMode(resolved.unattended, canPause);
}

function unattendedMode(policy: AgentHitlUnattendedPolicy, canPause: boolean): HitlRunMode {
    if (policy === 'allow') return 'allow';
    if (policy === 'pause' && canPause) return 'ask';
    return 'deny';
}

/**
 * The tools of a run nobody can answer, for the `deny` mode: a tool that would
 * have waited for approval is returned with its execution replaced by one that
 * throws {@link UNATTENDED_DENIED_MESSAGE}. The SDK turns a throw into an
 * error tool result the model reads and carries on from, records the call as
 * a failed step, and emits the same `tool_call` start / error events a failing
 * tool does — so the denial shows up in the session log. The real tool never
 * runs. A tool the user allowed for this session (the allow-list) is left as it
 * is, as is every tool that would not have asked.
 */
export function denyUnattendedTools<T extends ToolRecord>(
    tools: T[],
    resolved: ResolvedHitlConfig,
    allowedTools: ReadonlySet<string>,
    log?: HitlCallLog,
): T[] {
    if (!resolved.toolApprovalEnabled) return tools;
    const refuse = async (): Promise<never> => {
        throw new Error(UNATTENDED_DENIED_MESSAGE);
    };
    const gates = toolGates(tools);
    return tools.map((tool, index) => {
        const toolGate = gates[index];
        const { name, policyName, kind, scope } = toolGate;
        if (!name) return tool;
        const settings = toolSettingsFor(resolved, policyName, scope);
        if (hasExceptions(settings) || hasGate(tool)) {
            // Decided per call: one that would ask is refused (nobody can answer it), one an exception
            // blocks is blocked, the rest run.
            const refusal = (args: unknown): Error | null => {
                const decision = callDecision(resolved, tool, toolGate, args);
                if (decision.action === 'deny') return blockedCall(resolved, policyName, args, log, kind, scope);
                if (callAsks(decision, allowedTools, name)) {
                    return new HitlUnattendedCallError(decision.source === 'untrusted_output' ? UNATTENDED_OUTSIDE_OUTPUT_MESSAGE : undefined);
                }
                if (decision.source === 'exception') log?.note(name, args, decision);
                return null;
            };
            const refused = refuseCalls(tool, refusal);
            // A call this side refuses must not wait for another side's approval first.
            if (tool.needsApproval !== undefined) refused.needsApproval = (args: unknown) => refusal(args) === null && priorAsks(tool, args);
            return refused;
        }
        if (policyOf(resolved, settings, policyName, kind) !== 'always' || allowedTools.has(name)) return tool;
        const denied: Record<string, unknown> = { ...tool };
        for (const key of TOOL_CALLABLE_KEYS) {
            if (typeof denied[key] === 'function') denied[key] = refuse;
        }
        // A refusal is not transient: retrying it would only wait. Keep the rest of the policy.
        if (denied.retry && typeof denied.retry === 'object') denied.retry = { ...denied.retry, maxRetries: 0 };
        // Never serve a cached result for a call that is being refused.
        delete denied.cache;
        delete denied.needsApproval;
        return denied as T;
    });
}

/** Why a call made inside another tool is left out: a rule blocks it, it would ask first, or it would ask and nobody can answer. */
export type InnerCallRefusal = 'blocked' | 'needs_approval' | 'no_approver';

/**
 * Whether a tool may do, as part of its own call, what the tool `name` does (`read` describing a picture): the
 * settings of `name` decide, as for a call of its own. Only the model's own calls can wait for a person, so one that
 * would ask is refused here and the model is told. Null = go ahead.
 */
export function innerCallRefusal(
    resolved: ResolvedHitlConfig,
    mode: HitlRunMode,
    allowedTools: ReadonlySet<string>,
    name: string,
    args: unknown,
): InnerCallRefusal | null {
    if (!resolved.toolApprovalEnabled) return null;
    const decision = toolCallDecision(resolved, name, args);
    if (decision.action === 'deny') return 'blocked';
    if (mode === 'allow' || !callAsks(decision, allowedTools, name)) return null;
    return mode === 'ask' ? 'needs_approval' : 'no_approver';
}

/** One set of approval settings a sub-agent's tools answer to, and how it applies to this run. */
export interface ChildApprovalSide {
    hitl: ResolvedHitlConfig;
    mode: HitlRunMode;
}

/**
 * The tools of a sub-agent, gated the way the people who own it would gate them.
 * A sub-agent's tools answer to every side that applies to it: the delegating
 * agent's settings always, and, when the sub-agent is another agent, that agent's
 * own settings too. A tool that any side gates is gated; a side that cannot ask
 * anybody on this run (`deny`) refuses the call, whatever the other sides say.
 * Calls that wait for approval are applied first so a refusal is never undone.
 */
export function gateChildTools<T extends ToolRecord>(
    tools: T[],
    sides: ChildApprovalSide[],
    allowedTools: ReadonlySet<string>,
    log?: HitlCallLog,
): T[] {
    let gated = tools;
    for (const side of sides) {
        if (side.mode === 'ask') gated = applyToolApprovals(gated, side.hitl, allowedTools, log);
    }
    for (const side of sides) {
        if (side.mode === 'deny') gated = denyUnattendedTools(gated, side.hitl, allowedTools, log);
    }
    // A side that lets everything run still blocks what its exceptions block.
    for (const side of sides) {
        if (side.mode === 'allow') gated = applyToolBlocks(gated, side.hitl, log);
    }
    return gated;
}

/** Warnings/errors for the saved config — `agentConfigValidation` merges them into its report. */
export function validateHitlConfig(config: IAgentConfig): {
    errors: Array<{ field: string; message: string }>;
    warnings: Array<{ field: string; message: string }>;
} {
    const errors: Array<{ field: string; message: string }> = [];
    const warnings: Array<{ field: string; message: string }> = [];
    const hitl = config.humanInTheLoop;
    if (hitl === undefined || hitl === null) return { errors, warnings };
    if (typeof hitl !== 'object' || Array.isArray(hitl)) {
        errors.push({ field: 'humanInTheLoop', message: 'must be an object' });
        return { errors, warnings };
    }

    const enumCheck = (field: string, value: unknown, allowed: readonly string[]) => {
        if (value === undefined || value === null) return;
        if (typeof value !== 'string' || !allowed.includes(value)) {
            errors.push({ field, message: `must be one of: ${allowed.join(', ')}` });
        }
    };
    enumCheck('humanInTheLoop.onTimeout', hitl.onTimeout, ['deny', 'cancel']);
    enumCheck('humanInTheLoop.approvers', hitl.approvers, ['owner', 'owner_or_admin', 'project_members']);
    enumCheck('humanInTheLoop.onUserMessageWhilePending', hitl.onUserMessageWhilePending, ['reject', 'cancel_pending']);
    enumCheck('humanInTheLoop.unattended', hitl.unattended, ['deny', 'pause', 'allow']);

    const timeout = hitl.timeoutMinutes;
    if (timeout !== undefined && timeout !== null) {
        if (typeof timeout !== 'number' || !Number.isFinite(timeout)) {
            errors.push({ field: 'humanInTheLoop.timeoutMinutes', message: 'must be a number' });
        } else if (!Number.isInteger(timeout) || timeout < 0) {
            errors.push({ field: 'humanInTheLoop.timeoutMinutes', message: 'must be a whole number of minutes, 0 or more (0 = never expires)' });
        } else if (timeout > 60 * 24 * 365) {
            errors.push({ field: 'humanInTheLoop.timeoutMinutes', message: 'must be at most one year' });
        }
    }

    const approval = hitl.toolApproval;
    const approvalOn = resolveHitlConfig(hitl).toolApprovalEnabled;
    if (approval) {
        enumCheck('humanInTheLoop.toolApproval.defaultPolicy', approval.defaultPolicy, ['always', 'never']);
        for (const [tool, policy] of Object.entries(approval.tools ?? {})) {
            enumCheck(`humanInTheLoop.toolApproval.tools.${tool}`, policy, ['always', 'never']);
        }
        errors.push(...validateToolExceptions(approval.exceptions));
        const hasAny = Object.values(approval.exceptions ?? {}).some((list) => Array.isArray(list) && list.length > 0);
        if (hasAny && !approvalOn) {
            warnings.push({
                field: 'humanInTheLoop.toolApproval.exceptions',
                message: 'Approval exceptions apply only while "Ask before tools run" is on',
            });
        }
    }
    if (hitl.unattended === 'allow' && (approvalOn || hitl.askUser?.enabled)) {
        warnings.push({
            field: 'humanInTheLoop.unattended',
            message: 'With "Run without approval", schedules, API bridges and evaluations run this agent\'s gated tools with nobody approving them',
        });
    }
    if (hitl.askUser?.enabled && hitl.askUser.allowFreeText === false) {
        warnings.push({
            field: 'humanInTheLoop.askUser.allowFreeText',
            message: 'With free text off, every question the model asks must offer options to pick from',
        });
    }
    return { errors, warnings };
}
