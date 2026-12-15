/**
 * One runner for every background sub-agent: a background child is always a queued AgentRun. A `ref` sub-agent runs
 * its own agent. An `inline` sub-agent has no agent of its own, so its run is a run of the PARENT agent with the config
 * this module derives from its inline entry.
 *
 * That config is derived when the parent delegates and sealed into the run with the entry's name, the parent agent and
 * how the parent's turn reached it (`InlineSubagentTarget`, readBackgroundSeal). The worker hands it to the turn as
 * `AgentChatRequest.inlineSubagent`, and every leg of the run (first, continued, resumed) runs that config: a draft
 * edited after the delegation does not change a task already handed over.
 */

import type { IAgentConfig, IAgentSubagent } from '@/lib/database/provider/types.domain';
import type { AgentRuntimeContext } from '@/lib/services/runtimeContext';
import { activeSubagentEntries } from './subagentRoster';

/**
 * How the parent's turn reached an agent that only some surfaces may run (one a flow owns, a person's own in a portal),
 * as the server stamped it for that turn (assertOwnedAgentReachable).
 */
export interface InlineSubagentReach {
    source: 'flow' | 'playground' | 'portal';
    userId?: string;
    portalId?: string;
}

/** What a background run of an inline sub-agent executes, sealed by the platform when the parent delegated. */
export interface InlineSubagentTarget {
    /** The inline entry. */
    name: string;
    /** The parent agent the run belongs to: the reach below holds for this agent only. */
    agentKey: string;
    /** The config the run executes (`inlineSubagentRunConfig` of the parent's config at the delegation). */
    config: IAgentConfig;
    reach?: InlineSubagentReach;
}

/** The reach of the parent's turn, kept for an inline child of an owned agent; undefined for any other surface. */
export function inlineSubagentReachOf(runtimeContext: AgentRuntimeContext | undefined | null): InlineSubagentReach | undefined {
    const source = runtimeContext?.source;
    if (source === 'flow' || source === 'playground') return { source };
    if (source !== 'portal') return undefined;
    const portalId = runtimeContext?.metadata?.portalId;
    return {
        source,
        ...(runtimeContext?.userId ? { userId: runtimeContext.userId } : {}),
        ...(typeof portalId === 'string' && portalId ? { portalId } : {}),
    };
}

/**
 * The context the owner check of a run reads (assertOwnedAgentReachable): for an inline sub-agent's run of `agentKey`,
 * the reach its parent's turn had; for every other run (a ref child, a target sealed for another agent), its own.
 */
export function inlineSubagentReachContext(
    agentKey: string,
    target: InlineSubagentTarget | undefined,
    own: AgentRuntimeContext | undefined,
): AgentRuntimeContext | undefined {
    if (!target?.reach || target.agentKey !== agentKey) return own;
    return withOwnerReach(own, target.reach);
}

/** `own` with the reach of an owned agent's turn: the surface, the person and the portal that turn was stamped with. */
export function withOwnerReach(own: AgentRuntimeContext | undefined, reach: InlineSubagentReach): AgentRuntimeContext {
    return {
        ...(own ?? {}),
        source: reach.source,
        ...(reach.userId ? { userId: reach.userId } : {}),
        metadata: { ...(own?.metadata ?? {}), ...(reach.portalId ? { portalId: reach.portalId } : {}) },
    };
}

/**
 * The reach of an owned agent's delegating turn, for that agent only. Sealed with every background child of the turn
 * (ref or inline): the turn the child's result starts in the parent's session runs with it, as the delegating turn did.
 */
export interface OwnerReachGrant {
    agentKey: string;
    reach: InlineSubagentReach;
}

function isInlineSubagentReach(value: unknown): value is InlineSubagentReach {
    if (!value || typeof value !== 'object') return false;
    const v = value as Partial<InlineSubagentReach>;
    return ['flow', 'playground', 'portal'].includes(String(v.source))
        && (v.userId === undefined || (typeof v.userId === 'string' && v.userId.length > 0))
        && (v.portalId === undefined || (typeof v.portalId === 'string' && v.portalId.length > 0));
}

/** Whether a sealed value is a well-formed `OwnerReachGrant`. */
export function isOwnerReachGrant(value: unknown): value is OwnerReachGrant {
    if (!value || typeof value !== 'object') return false;
    const v = value as Partial<OwnerReachGrant>;
    return typeof v.agentKey === 'string' && v.agentKey.length > 0 && isInlineSubagentReach(v.reach);
}

/** The inline sub-agent a background run was started for is not in the version it runs (removed, renamed or off). */
export class InlineSubagentMissingError extends Error {
    constructor(name: string) {
        super(`Sub-agent "${name}" is not an inline sub-agent of this agent version, so its background run cannot start.`);
        this.name = 'InlineSubagentMissingError';
    }
}

/** The enabled inline entry of `name`, as a run of the parent's roster would find it. */
export function findInlineSubagent(parent: Pick<IAgentConfig, 'subagents' | 'subagentPolicy'>, name: string): IAgentSubagent | undefined {
    return activeSubagentEntries(parent).find((entry) => entry.kind === 'inline' && entry.name === name);
}

/**
 * The config an inline sub-agent's background run runs with:
 * - its own definition: prompt (or its name and header, as the SDK makes of a child without one), model (else the
 *   parent's, with the parent's sampling and reasoning settings), tool bindings, knowledge, limits and output schema;
 * - from the parent, what keeps it safe and renders its prompt as the parent's would: guardrails, PII protection,
 *   approvals, citations, prompt variables;
 * - nothing that starts more work or reaches other people: no sub-agents, background sub-agents, reminders, canvas,
 *   Cowork, client tools, callback, memory, sandbox or skills.
 *
 * Throws `InlineSubagentMissingError` when the version has no such enabled inline entry.
 */
export function inlineSubagentRunConfig(parent: IAgentConfig, name: string): IAgentConfig {
    const entry = findInlineSubagent(parent, name);
    if (!entry) throw new InlineSubagentMissingError(name);
    const ownModel = typeof entry.modelKey === 'string' && entry.modelKey.length > 0 && entry.modelKey !== parent.modelKey;
    const prompt = entry.systemPrompt?.trim()
        ? entry.systemPrompt
        : `You are ${entry.title || entry.name}. ${entry.header || entry.title || entry.name}`;
    return {
        ...(ownModel ? { modelKey: entry.modelKey } : {
            ...(parent.modelKey !== undefined ? { modelKey: parent.modelKey } : {}),
            ...(parent.reasoningEffort !== undefined ? { reasoningEffort: parent.reasoningEffort } : {}),
            ...(parent.reasoningBudgetTokens !== undefined ? { reasoningBudgetTokens: parent.reasoningBudgetTokens } : {}),
            ...(parent.temperature !== undefined ? { temperature: parent.temperature } : {}),
            ...(parent.topP !== undefined ? { topP: parent.topP } : {}),
        }),
        ...(parent.maxTokens !== undefined ? { maxTokens: parent.maxTokens } : {}),
        systemPrompt: prompt,
        ...(parent.promptVariables ? { promptVariables: parent.promptVariables } : {}),
        ...(parent.variables ? { variables: parent.variables } : {}),
        ...(entry.knowledgeEngineKey ? { knowledgeEngineKey: entry.knowledgeEngineKey } : {}),
        ...(entry.toolBindings?.length ? { toolBindings: entry.toolBindings } : {}),
        ...(parent.guardrails ? { guardrails: parent.guardrails } : {}),
        ...(parent.inputGuardrailKey ? { inputGuardrailKey: parent.inputGuardrailKey } : {}),
        ...(parent.outputGuardrailKey ? { outputGuardrailKey: parent.outputGuardrailKey } : {}),
        ...(parent.piiProtection !== undefined ? { piiProtection: parent.piiProtection } : {}),
        ...(parent.humanInTheLoop ? { humanInTheLoop: parent.humanInTheLoop } : {}),
        ...(parent.citations !== undefined ? { citations: parent.citations } : {}),
        ...(entry.limits ? { runtime: { limits: entry.limits } } : {}),
        ...(entry.outputSchema ? { structuredOutput: { enabled: true, schema: entry.outputSchema } } : {}),
    };
}

/** `config` as the run executes it: the config sealed at the delegation when the run is an inline sub-agent's, else unchanged. */
export function applyInlineSubagentTarget(config: IAgentConfig, target: InlineSubagentTarget | undefined): IAgentConfig {
    return target ? target.config : config;
}

/** A sealed target as it came out of the seal: only a well-formed one counts. */
export function isInlineSubagentTarget(value: unknown): value is InlineSubagentTarget {
    if (!value || typeof value !== 'object') return false;
    const v = value as Partial<InlineSubagentTarget>;
    const reachOk = v.reach === undefined || isInlineSubagentReach(v.reach);
    return typeof v.name === 'string' && v.name.length > 0
        && typeof v.agentKey === 'string' && v.agentKey.length > 0
        && typeof v.config === 'object' && v.config !== null && !Array.isArray(v.config)
        && reachOk;
}
