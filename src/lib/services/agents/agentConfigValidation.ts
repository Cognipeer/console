/**
 * Validates an agent config before it is saved or published.
 *
 * The runtime is deliberately forgiving: a missing tool, a deleted knowledge
 * base or a sub-agent whose reference no longer resolves is logged and
 * SKIPPED, so one stale reference does not take the whole agent down. The
 * cost of that was that a broken config saved with a 200, and the operator
 * found out from an agent that quietly had fewer tools than they gave it — or
 * from a limit that never fired. This is the check that turns those into an
 * error at save time, with the field that is wrong.
 *
 * Two kinds of result:
 *  - errors block the save: the agent would not run as configured;
 *  - warnings do not: it runs, but something is probably not what was meant.
 */

import { getFlowsHost } from '@/enterprise/flows';
import { CHANNEL_TOOL_NAMES, isChannelToolName } from '@/enterprise/channel-tools';
import { COWORK_NETWORK_SCOPES } from '@/enterprise/cowork';
import { getConfig } from '@/lib/core/config';
import { normalizeOcrSettings } from '@/lib/services/extraction/settings';
import {
    parseClock,
    RECURRING_MIN_INTERVAL_FLOOR_MINUTES,
    REMINDER_INSTRUCTIONS_MAX_CHARS,
    type RecurringPlatformLimits,
} from './agentRemindersConfig';
import { isValidTriggerTimezone } from './agentTriggerSchedule';
import type { IAgentRecurringRemindersConfig } from '@/lib/database/provider/types.domain';
import { validateAgentSessionConfig } from '@/enterprise/agent-rooms';
import { validateAgentBusyConfig } from './agentBusyConfig';
import { hasKnowledgeConfigured } from './agentKnowledgeBindings';
import { getCrawler, crawlerHasCredentials, crawlerHasHostScope } from '@/lib/services/crawler';
import { getDatabase, type IAgentConfig, type IAgentToolBinding } from '@/lib/database';
import { entityDaysAboveCap } from '@/lib/retention/caps';
import { licensedPlanCaps } from '@/lib/retention/planCaps';
import { getDisabledToolNames } from '@/lib/services/mcp/mcpService';
import { bindsAllTools } from '@/lib/shared/agentToolBindings';
import { AGENT_SANDBOX_SECRET_MASK } from './agentSandboxSecrets';
import {
    resolveAgentBindingMcpServer,
    resolveAgentBindingTool,
    resolveAgentKnowledgeModule,
} from './bindingResolution';
import { isUsableByAgent } from './agentOwnedResources';
import { validateSeedFiles } from './agentSandboxSeedFiles';
import { unsuppliableRequiredVariables, validateVariableDeclaration } from './agentVariables';
import { resolveSubagentTarget } from './subagentRoster';
import { subagentConfigIssues } from './subagentConfigRules';
import { SANDBOX_MODES, resolveSandboxMode } from './agentSandboxMode';
import { MAX_PER_SOURCE_LIMIT, RETRIEVED_SOURCE_FROM } from './citationSettings';
import { WEB_SEARCH_MAX_RESULTS, webSearchSafeSearchOf } from '@/lib/services/webSearch/agentLimits';

/** What a sandbox instance id looks like (a UUID or a database id). */
const SANDBOX_INSTANCE_ID = /^[A-Za-z0-9_-]{1,128}$/;
import { resolveSandboxAvailability } from './agentSandboxTools';
import { validateHitlConfig } from './agentHumanInTheLoop';
import { lethalTrifectaWarnings, type TrifectaWarningRecords } from './agentTrifectaWarning';
import { resolveSourceType } from '@/lib/services/mcp/serverView';
import { serverHintsTrusted } from '@/lib/services/tools/actionAnnotations';
import { getToolAnnotationOverrides } from '@/lib/services/mcp/toolOverrides';
import { checkEmbeddedClientTools } from './agentClientTools';
import { normalizeAttachmentsFolder, SESSION_FILE_OUTPUTS_LIMITS } from './sessionFilesConfig';
import { inspectFileBucket } from './sessionFilesBucket';
import { reasoningConfigIssues } from './agentReasoning';
import { resolveAgentMemoryStore } from './agentMemoryStore';
import { isRetiredAgentConfigField } from './retiredAgentConfig';
import { notInInstallationMessage, packageUpgradeMessage } from '@/lib/license/packageMessages';
import { providerRegistry } from '@/lib/providers/registry';
import { resolveModelCapabilities } from '@/lib/services/models/modelCapabilities';
import {
    MEDIA_SOURCE_KEY,
    checkMediaBindingShape,
    isMediaBinding,
    mediaBindingOf,
    mediaKindsOf,
    mediaModelProblem,
    mediaRequirementMet,
    mediaUsesBucket,
    onMediaKinds,
    type MediaRequirement,
} from './mediaCapabilities';
import { resolveAttachmentsConfig } from './sessionFilesConfig';

export interface AgentConfigIssue {
    /** Dotted path into the config, e.g. `runtime.limits.maxCostUsd`. */
    field: string;
    message: string;
    /** A stable id for a warning a screen may treat on its own (`lethal_trifecta`). */
    code?: string;
}

export interface AgentConfigValidation {
    errors: AgentConfigIssue[];
    warnings: AgentConfigIssue[];
}

const CONTEXT_POLICIES = new Set(['raw', 'summary_only', 'hybrid']);
const PLANNING_MODES = new Set(['off', 'todo', 'planner_executor', 'reasoning_then_tools']);
const REPLAN_POLICIES = new Set(['never', 'on_failure', 'on_conflict', 'every_n_steps']);
const PROFILES = new Set(['fast', 'balanced', 'deep', 'research']);
const TOOL_RESPONSE_POLICIES = new Set(['keep_full', 'keep_structured', 'summarize_archive', 'drop']);
const SYSTEM_TOOLS = new Set(['browser_use', 'web_search', 'crawler', 'channel', MEDIA_SOURCE_KEY]);

type Issues = AgentConfigValidation;

/** A Cowork internet list's id, as the module stores it (`cowork/lib/networkLists.ts`). */
const COWORK_NETWORK_LIST_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * `config.cowork.network`: on or off, where (`restricted`, `list` with its list, `all`). Whether the list still exists
 * is not checked here: a list that is gone means no internet for the commands (the module fails closed).
 */
function validateCoworkNetwork(network: unknown, issues: Issues): void {
    if (network === undefined || network === null) return;
    if (typeof network !== 'object' || Array.isArray(network)) {
        issues.errors.push({ field: 'cowork.network', message: 'must be an object' });
        return;
    }
    const value = network as Record<string, unknown>;
    for (const key of Object.keys(value)) {
        if (key !== 'enabled' && key !== 'scope' && key !== 'listId') {
            issues.errors.push({ field: `cowork.network.${key}`, message: 'is not a Cowork internet setting (enabled, scope, listId)' });
        }
    }
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
        issues.errors.push({ field: 'cowork.network.enabled', message: 'must be true or false' });
    }
    if (value.scope !== undefined && !(COWORK_NETWORK_SCOPES as readonly unknown[]).includes(value.scope)) {
        issues.errors.push({ field: 'cowork.network.scope', message: `must be one of ${COWORK_NETWORK_SCOPES.join(', ')}` });
    }
    if (value.listId !== undefined && (typeof value.listId !== 'string' || !COWORK_NETWORK_LIST_ID.test(value.listId))) {
        issues.errors.push({ field: 'cowork.network.listId', message: 'must be the id of a Cowork internet list' });
    }
    if (value.scope === 'list' && value.enabled === true && value.listId === undefined) {
        issues.errors.push({ field: 'cowork.network.listId', message: 'is required when the scope is a list' });
    }
}

function isNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

/** A number knob: absent is fine, present must be finite and within range. */
function checkNumber(
    issues: Issues,
    field: string,
    value: unknown,
    rule: { min?: number; max?: number; integer?: boolean; exclusiveMin?: boolean },
): void {
    if (value === undefined || value === null) return;
    if (!isNumber(value)) {
        issues.errors.push({ field, message: 'must be a number' });
        return;
    }
    if (rule.integer && !Number.isInteger(value)) {
        issues.errors.push({ field, message: 'must be a whole number' });
        return;
    }
    if (rule.min !== undefined && (rule.exclusiveMin ? value <= rule.min : value < rule.min)) {
        issues.errors.push({ field, message: `must be ${rule.exclusiveMin ? 'greater than' : 'at least'} ${rule.min}` });
    }
    if (rule.max !== undefined && value > rule.max) {
        issues.errors.push({ field, message: `must be at most ${rule.max}` });
    }
}

function checkEnum(issues: Issues, field: string, value: unknown, allowed: Set<string>): void {
    if (value === undefined || value === null) return;
    if (typeof value !== 'string' || !allowed.has(value)) {
        issues.errors.push({ field, message: `must be one of: ${[...allowed].join(', ')}` });
    }
}

/** `reminders.recurring`: shape and ranges are errors; a value over the platform ceiling is a warning (the ceiling runs). */
function validateRecurringReminders(issues: Issues, recurring: unknown, platform: RecurringPlatformLimits): void {
    if (recurring === undefined || recurring === null) return;
    if (typeof recurring !== 'object' || Array.isArray(recurring)) {
        issues.errors.push({ field: 'reminders.recurring', message: 'must be an object' });
        return;
    }
    const value = recurring as IAgentRecurringRemindersConfig;
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
        issues.errors.push({ field: 'reminders.recurring.enabled', message: 'must be true or false' });
    }
    checkNumber(issues, 'reminders.recurring.maxActiveSeriesPerUser', value.maxActiveSeriesPerUser, { min: 1, max: 100, integer: true });
    checkNumber(issues, 'reminders.recurring.minIntervalMinutes', value.minIntervalMinutes, { min: RECURRING_MIN_INTERVAL_FLOOR_MINUTES, max: 31 * 24 * 60, integer: true });
    checkNumber(issues, 'reminders.recurring.maxDurationDays', value.maxDurationDays, { min: 1, max: 366, integer: true });
    checkNumber(issues, 'reminders.recurring.defaultDurationDays', value.defaultDurationDays, { min: 1, max: 366, integer: true });
    checkNumber(issues, 'reminders.recurring.maxOccurrences', value.maxOccurrences, { min: 1, max: 1000, integer: true });
    checkNumber(issues, 'reminders.recurring.maxPerMonth', value.maxPerMonth, { min: 1, max: 744, integer: true });
    if (value.quietHours !== undefined && value.quietHours !== null) {
        if (typeof value.quietHours !== 'object' || Array.isArray(value.quietHours)) {
            issues.errors.push({ field: 'reminders.recurring.quietHours', message: 'must be an object' });
        } else {
            if (value.quietHours.enabled !== undefined && typeof value.quietHours.enabled !== 'boolean') {
                issues.errors.push({ field: 'reminders.recurring.quietHours.enabled', message: 'must be true or false' });
            }
            for (const key of ['start', 'end'] as const) {
                const clock = value.quietHours[key];
                if (clock !== undefined && clock !== null && !parseClock(clock)) {
                    issues.errors.push({ field: `reminders.recurring.quietHours.${key}`, message: 'must be a time as HH:MM (24 hours)' });
                }
            }
        }
    }
    if (value.defaultTimezone !== undefined && value.defaultTimezone !== null && !isValidTriggerTimezone(value.defaultTimezone)) {
        issues.errors.push({ field: 'reminders.recurring.defaultTimezone', message: 'must be an IANA timezone, e.g. Europe/Istanbul' });
    }
    const over = (field: string, setting: unknown, cap: number) => {
        if (isNumber(setting) && setting > cap) {
            issues.warnings.push({ field, message: `the platform allows at most ${cap}; ${cap} is used` });
        }
    };
    over('reminders.recurring.maxActiveSeriesPerUser', value.maxActiveSeriesPerUser, platform.maxActiveSeriesPerUser);
    over('reminders.recurring.maxDurationDays', value.maxDurationDays, platform.maxDurationDays);
    over('reminders.recurring.maxOccurrences', value.maxOccurrences, platform.maxOccurrences);
    over('reminders.recurring.maxPerMonth', value.maxPerMonth, platform.maxPerMonth);
    if (value.enabled === true && !platform.enabled) {
        issues.warnings.push({ field: 'reminders.recurring.enabled', message: 'repeating reminders are turned off on this server (AGENT_REMINDER_SERIES_ENABLED=false)' });
    }
}

/** Whether the agent can call anything that returns a tool result (tools, knowledge, sub-agents, skills, memory, sandbox, client tools). */
function agentHasTools(config: IAgentConfig): boolean {
    return Boolean(
        config.toolBindings?.length
        || config.knowledgeBindings?.length
        || config.knowledgeEngineKey
        || config.subagents?.length
        || config.skills?.length
        || config.clientTools?.length
        || config.memory?.enabled
        || config.memory?.history?.enabled
        || config.sandbox?.enabled,
    );
}

/**
 * The checks that need nothing but the config itself — no database lookups.
 * validateAgentConfig runs these first.
 */
export function validateAgentConfigShape(config: IAgentConfig): AgentConfigValidation {
    const issues: Issues = { errors: [], warnings: [] };
    if (config.kind === 'external') return issues;
    if (config.kind === 'flow') {
        checkFlowAgentShape(issues, config);
        return issues;
    }
    if (config.kind !== undefined && config.kind !== 'native') {
        issues.errors.push({ field: 'kind', message: 'must be one of: native, external, flow' });
        return issues;
    }

    if (!config.modelKey) issues.errors.push({ field: 'modelKey', message: 'A model is required' });
    checkAdditionalModelsShape(issues, config);
    checkCitationsShape(issues, config.citations);
    checkSkillPolicyShape(issues, config);
    issues.errors.push(...reasoningConfigIssues(config));
    if (config.systemPrompt && config.promptKey) {
        issues.warnings.push({
            field: 'promptKey',
            message: 'Both an inline system prompt and a prompt template are set; the inline prompt is used',
        });
    }
    checkNumber(issues, 'topP', config.topP, { min: 0, max: 1 });
    checkNumber(issues, 'maxTokens', config.maxTokens, { min: 1, integer: true });

    const runtime = config.runtime ?? {};
    checkEnum(issues, 'runtime.profile', runtime.profile, PROFILES);

    const limits = runtime.limits ?? {};
    checkNumber(issues, 'runtime.limits.maxToolCalls', limits.maxToolCalls, { min: 1, integer: true, max: 500 });
    checkNumber(issues, 'runtime.limits.maxParallelTools', limits.maxParallelTools, { min: 1, integer: true, max: 50 });
    checkNumber(issues, 'runtime.limits.maxContextTokens', limits.maxContextTokens, { min: 1_000, integer: true });
    checkNumber(issues, 'runtime.limits.maxTotalOutputTokens', limits.maxTotalOutputTokens, { min: 1, integer: true });
    checkNumber(issues, 'runtime.limits.maxCostUsd', limits.maxCostUsd, { min: 0, exclusiveMin: true });
    checkNumber(issues, 'runtime.limits.maxWallClockMs', limits.maxWallClockMs, { min: 1_000, integer: true });

    const planning = runtime.planning ?? {};
    checkEnum(issues, 'runtime.planning.mode', planning.mode, PLANNING_MODES);
    checkEnum(issues, 'runtime.planning.replanPolicy', planning.replanPolicy, REPLAN_POLICIES);
    if (planning.replanPolicy === 'every_n_steps') {
        if (!isNumber(planning.everyNSteps)) {
            issues.errors.push({ field: 'runtime.planning.everyNSteps', message: 'is required when replanning every N steps' });
        } else {
            checkNumber(issues, 'runtime.planning.everyNSteps', planning.everyNSteps, { min: 1, integer: true });
        }
    }

    const summarization = runtime.summarization ?? {};
    checkNumber(issues, 'runtime.summarization.maxTokens', summarization.maxTokens, { min: 1_000, integer: true });
    checkNumber(issues, 'runtime.summarization.summaryTriggerTokens', summarization.summaryTriggerTokens, { min: 1_000, integer: true });
    checkNumber(issues, 'runtime.summarization.summaryPromptMaxTokens', summarization.summaryPromptMaxTokens, { min: 1_000, integer: true });
    if (isNumber(summarization.summaryTriggerTokens) && isNumber(limits.maxContextTokens)
        && summarization.summaryTriggerTokens >= limits.maxContextTokens) {
        issues.warnings.push({
            field: 'runtime.summarization.summaryTriggerTokens',
            message: 'is not below maxContextTokens, so the context is clamped before it is ever summarized',
        });
    }

    const context = runtime.context ?? {};
    checkEnum(issues, 'runtime.context.policy', context.policy, CONTEXT_POLICIES);
    checkEnum(issues, 'runtime.context.toolResponsePolicy', context.toolResponsePolicy, TOOL_RESPONSE_POLICIES);
    checkNumber(issues, 'runtime.context.lastTurnsToKeep', context.lastTurnsToKeep, { min: 1, integer: true });
    if (context.policy === 'summary_only' && summarization.enable === false) {
        issues.errors.push({
            field: 'runtime.context.policy',
            message: '"summary_only" needs summarization enabled — without a summary the agent keeps only the current turn',
        });
    }

    // The SDK summarizes only tool results. With nothing that produces them, summarization never runs: the `hybrid`
    // policy drops turns older than a set `lastTurnsToKeep` (facts from them are lost silently), and without one keeps
    // every turn until the context limit drops the oldest.
    const summarizationConfigured = (runtime.summarization !== undefined && summarization.enable !== false)
        || context.policy === 'summary_only' || context.policy === 'hybrid';
    if (summarizationConfigured && !agentHasTools(config)) {
        issues.warnings.push({
            field: 'runtime.summarization',
            message: 'Summarization only compresses tool results, and this agent has no tools, so it never summarizes. '
                + (context.policy === 'summary_only'
                    ? 'With "summary_only" the agent keeps only the current turn.'
                    : context.policy === 'raw' || !isNumber(context.lastTurnsToKeep)
                        ? 'Older turns are kept as they are until the context limit, which then drops the oldest without a summary.'
                        : `With the "hybrid" context policy, turns older than the last ${context.lastTurnsToKeep} are dropped without a summary.`),
        });
    }

    const toolResponses = runtime.toolResponses ?? {};
    checkEnum(issues, 'runtime.toolResponses.defaultPolicy', toolResponses.defaultPolicy, TOOL_RESPONSE_POLICIES);
    for (const [tool, policy] of Object.entries(toolResponses.retentionByTool ?? {})) {
        checkEnum(issues, `runtime.toolResponses.retentionByTool.${tool}`, policy, TOOL_RESPONSE_POLICIES);
    }
    checkNumber(issues, 'runtime.toolResponses.maxToolResponseChars', toolResponses.maxToolResponseChars, { min: 100, integer: true });
    checkNumber(issues, 'runtime.toolResponses.maxToolResponseTokens', toolResponses.maxToolResponseTokens, { min: 50, integer: true });

    if (runtime.askUser) {
        issues.warnings.push({
            field: 'runtime.askUser',
            message: 'Asking the user mid-run is not supported by any Cognipeer channel and is ignored',
        });
    }

    const structured = config.structuredOutput;
    if (structured?.enabled) {
        const schema = structured.schema as { type?: unknown; properties?: unknown } | undefined;
        if (!schema || typeof schema !== 'object') {
            issues.errors.push({ field: 'structuredOutput.schema', message: 'A JSON schema is required when structured output is on' });
        } else if (schema.type !== 'object') {
            issues.errors.push({ field: 'structuredOutput.schema', message: 'The schema\'s top level must be `type: "object"`' });
        } else if (!schema.properties || typeof schema.properties !== 'object'
            || Object.keys(schema.properties as object).length === 0) {
            issues.errors.push({ field: 'structuredOutput.schema', message: 'The schema declares no properties' });
        }
    }

    // Declared variables: names, types, enums, defaults.
    for (const issue of validateVariableDeclaration(config.variables)) issues.errors.push({ field: issue.field, message: issue.message });

    const budget = config.budget as { maxCostUsd?: unknown; onReach?: unknown; allowClientOverride?: unknown } | undefined;
    if (budget !== undefined && budget !== null) {
        if (typeof budget !== 'object' || Array.isArray(budget)) {
            issues.errors.push({ field: 'budget', message: 'must be an object: { maxCostUsd, onReach }' });
        } else {
            if (!isNumber(budget.maxCostUsd)) {
                issues.errors.push({ field: 'budget.maxCostUsd', message: 'is required and must be a number' });
            } else {
                checkNumber(issues, 'budget.maxCostUsd', budget.maxCostUsd, { min: 0, exclusiveMin: true });
            }
            if (budget.onReach !== 'pause' && budget.onReach !== 'stop') {
                issues.errors.push({ field: 'budget.onReach', message: 'must be one of: pause, stop' });
            }
            if (budget.allowClientOverride !== undefined && typeof budget.allowClientOverride !== 'boolean') {
                issues.errors.push({ field: 'budget.allowClientOverride', message: 'must be a boolean' });
            }
        }
    }

    const callback = config.callback;
    if (callback) {
        if (callback.url !== undefined && callback.url !== '') {
            const parsed = URL.canParse(callback.url) ? new URL(callback.url) : null;
            if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || callback.url.length > 2048) {
                issues.errors.push({ field: 'callback.url', message: 'must be an http(s) URL of at most 2048 characters' });
            } else if (parsed.protocol === 'http:') {
                issues.warnings.push({ field: 'callback.url', message: 'Callbacks over plain http can be read in transit; prefer https.' });
            }
        }
        if (typeof callback.secret === 'string' && callback.secret !== '' && callback.secret !== AGENT_SANDBOX_SECRET_MASK
            && (callback.url === undefined || callback.url === null || callback.url === '')) {
            // Saved as-is, the secret would be dropped together with the URL-less callback and nothing would ever be signed.
            issues.errors.push({ field: 'callback.secret', message: 'needs callback.url — a secret signs the calls to that URL' });
        }
        if (typeof callback.secret === 'string' && callback.secret !== '' && callback.secret !== AGENT_SANDBOX_SECRET_MASK
            && (callback.secret.length < 16 || callback.secret.length > 256)) {
            issues.errors.push({ field: 'callback.secret', message: 'must be 16–256 characters' });
        }
        if (callback.secret && callback.secret !== AGENT_SANDBOX_SECRET_MASK && !callback.url) {
            issues.errors.push({ field: 'callback.secret', message: 'needs a callback URL' });
        }
    }

    if (config.clientTools !== undefined) {
        const checked = checkEmbeddedClientTools(config.clientTools);
        if (!checked.ok) {
            for (const problem of checked.errors) issues.errors.push({ field: problem.field, message: problem.message });
        }
    }

    if (config.clientToolSurfaces !== undefined) {
        const surfaces = config.clientToolSurfaces as unknown;
        if (!surfaces || typeof surfaces !== 'object' || Array.isArray(surfaces)) {
            issues.errors.push({ field: 'clientToolSurfaces', message: 'must be an object' });
        } else {
            for (const [key, value] of Object.entries(surfaces)) {
                // A page that embeds a portal is the portal's setting now (`agents[].agentClientTools`): a stored agent
                // may still carry `portal`; it is accepted, ignored and dropped on save (`RETIRED_AGENT_CONFIG_FIELDS`).
                if (isRetiredAgentConfigField('clientToolSurfaces', key)) continue;
                if (!['api', 'playground'].includes(key)) issues.errors.push({ field: `clientToolSurfaces.${key}`, message: 'unknown surface (api, playground)' });
                else if (typeof value !== 'boolean') issues.errors.push({ field: `clientToolSurfaces.${key}`, message: 'must be true or false' });
            }
        }
    }

    const attachments = config.attachments;
    if (attachments) {
        checkNumber(issues, 'attachments.maxFiles', attachments.maxFiles, { min: 1, max: 100, integer: true });
        checkNumber(issues, 'attachments.maxFileSizeMb', attachments.maxFileSizeMb, { min: 0, exclusiveMin: true, max: getConfig().limits.fileUploadMaxMb });
        checkNumber(issues, 'attachments.inlineMaxTokens', attachments.inlineMaxTokens, { min: 100, integer: true });
        checkNumber(issues, 'attachments.readPageChars', attachments.readPageChars, { min: 500, max: 200_000, integer: true });
        checkNumber(issues, 'attachments.retentionDays', attachments.retentionDays, { min: 1, max: 3650 });
        checkNumber(issues, 'attachments.maxImages', attachments.maxImages, { min: 1, max: 50, integer: true });
        checkNumber(issues, 'attachments.maxBytes', attachments.maxBytes, { min: 100_000, max: 200_000_000, integer: true });
        checkNumber(issues, 'attachments.carryRecentImages', attachments.carryRecentImages, { min: 0, max: 20, integer: true });
        if (attachments.allowedMimeTypes !== undefined
            && (!Array.isArray(attachments.allowedMimeTypes) || attachments.allowedMimeTypes.some((entry) => typeof entry !== 'string'))) {
            issues.errors.push({ field: 'attachments.allowedMimeTypes', message: 'must be a list of MIME types (image/* is allowed)' });
        }
        for (const flag of ['enabled', 'attachNewUploads'] as const) {
            if (attachments[flag] !== undefined && typeof attachments[flag] !== 'boolean') {
                issues.errors.push({ field: `attachments.${flag}`, message: 'must be true or false' });
            }
        }
        const outputs = attachments.outputs;
        if (outputs !== undefined && outputs !== null) {
            if (typeof outputs !== 'object' || Array.isArray(outputs)) {
                issues.errors.push({ field: 'attachments.outputs', message: 'must be an object' });
            } else {
                if (outputs.enabled !== undefined && typeof outputs.enabled !== 'boolean') {
                    issues.errors.push({ field: 'attachments.outputs.enabled', message: 'must be true or false' });
                }
                checkNumber(issues, 'attachments.outputs.maxFilesPerTurn', outputs.maxFilesPerTurn, { min: 1, max: SESSION_FILE_OUTPUTS_LIMITS.maxFilesPerTurn, integer: true });
                checkNumber(issues, 'attachments.outputs.maxFileSizeMb', outputs.maxFileSizeMb, { min: 0, exclusiveMin: true, max: Math.min(SESSION_FILE_OUTPUTS_LIMITS.maxFileSizeMb, getConfig().limits.fileUploadMaxMb) });
            }
        }
        // OCR for uploads: the shape only here (null = none); the model it names is checked against the project below.
        if (attachments.ocr !== undefined && attachments.ocr !== null) {
            const ocr = normalizeOcrSettings(attachments.ocr);
            if (ocr.error) issues.errors.push({ field: 'attachments.ocr', message: ocr.error });
        }
        const folder = normalizeAttachmentsFolder(attachments.folder);
        if (folder.error) issues.errors.push({ field: 'attachments.folder', message: folder.error });
        if (attachments.bucketKey !== undefined && typeof attachments.bucketKey !== 'string') {
            issues.errors.push({ field: 'attachments.bucketKey', message: 'must be a bucket key' });
        } else if ((attachments.enabled === true || attachments.outputs?.enabled === true) && !attachments.bucketKey?.trim()) {
            // Files (uploads or the agent's own outputs) are kept in a bucket of the project; there is no built-in storage to fall back to.
            issues.errors.push({ field: 'attachments.bucketKey', message: 'Choose a bucket to keep the files in' });
        }
    }

    // Session rooms (`config.session`): scope, rotation, who may write, busy behaviour, invites.
    for (const issue of validateAgentSessionConfig((config as { session?: unknown }).session)) issues.errors.push(issue);
    // What the agent does with a message that arrives while it answers (`config.busy`).
    for (const issue of validateAgentBusyConfig((config as { busy?: unknown }).busy)) issues.errors.push(issue);

    const reminders = config.reminders;
    if (reminders !== undefined && reminders !== null) {
        if (typeof reminders !== 'object' || Array.isArray(reminders)) {
            issues.errors.push({ field: 'reminders', message: 'must be an object' });
        } else {
            const platform = getConfig().agent.reminders;
            if (reminders.enabled !== undefined && typeof reminders.enabled !== 'boolean') {
                issues.errors.push({ field: 'reminders.enabled', message: 'must be true or false' });
            }
            checkNumber(issues, 'reminders.minDelaySeconds', reminders.minDelaySeconds, { min: 30, max: 30 * 24 * 3600, integer: true });
            checkNumber(issues, 'reminders.maxHorizonHours', reminders.maxHorizonHours, { min: 1, max: 720, integer: true });
            checkNumber(issues, 'reminders.maxActivePerSession', reminders.maxActivePerSession, { min: 1, max: 1000, integer: true });
            checkNumber(issues, 'reminders.maxFiresPerSession', reminders.maxFiresPerSession, { min: 1, max: 100_000, integer: true });
            checkEnum(issues, 'reminders.runClass', reminders.runClass, new Set(['default', 'deferred']));
            checkEnum(issues, 'reminders.whenBusy', reminders.whenBusy, new Set(['postpone', 'skip']));
            checkEnum(issues, 'reminders.afterUntrustedContent', reminders.afterUntrustedContent, new Set(['approve', 'deny', 'allow']));
            if (reminders.instructions !== undefined && reminders.instructions !== null) {
                if (typeof reminders.instructions !== 'string') {
                    issues.errors.push({ field: 'reminders.instructions', message: 'must be text' });
                } else if (reminders.instructions.length > REMINDER_INSTRUCTIONS_MAX_CHARS) {
                    issues.errors.push({ field: 'reminders.instructions', message: `must be at most ${REMINDER_INSTRUCTIONS_MAX_CHARS} characters` });
                }
            }
            // The platform caps every limit; a higher value saves but is not what runs.
            const over = (field: string, value: unknown, cap: number, kind: 'max' | 'min') => {
                if (!isNumber(value)) return;
                if (kind === 'max' ? value > cap : value < cap) {
                    issues.warnings.push({ field, message: `the platform ${kind === 'max' ? 'allows at most' : 'requires at least'} ${cap}; ${cap} is used` });
                }
            };
            over('reminders.minDelaySeconds', reminders.minDelaySeconds, platform.minDelaySeconds, 'min');
            over('reminders.maxHorizonHours', reminders.maxHorizonHours, platform.maxHorizonHours, 'max');
            over('reminders.maxActivePerSession', reminders.maxActivePerSession, platform.maxActivePerSession, 'max');
            over('reminders.maxFiresPerSession', reminders.maxFiresPerSession, platform.maxFiresPerSession, 'max');
            if (reminders.enabled === true && !platform.enabled) {
                issues.warnings.push({ field: 'reminders.enabled', message: 'reminders are turned off on this server (AGENT_REMINDERS_ENABLED=false)' });
            }
            validateRecurringReminders(issues, reminders.recurring, platform.recurring);
        }
    }

    const canvas = config.canvas;
    if (canvas !== undefined && canvas !== null) {
        if (typeof canvas !== 'object' || Array.isArray(canvas)) {
            issues.errors.push({ field: 'canvas', message: 'must be an object' });
        } else if (canvas.enabled !== undefined && typeof canvas.enabled !== 'boolean') {
            issues.errors.push({ field: 'canvas.enabled', message: 'must be true or false' });
        } else if (canvas.enabled === true && !getConfig().agent.canvas.enabled) {
            issues.warnings.push({ field: 'canvas.enabled', message: 'canvases are turned off on this server (AGENT_CANVAS_ENABLED=false)' });
        }
    }

    const cowork = config.cowork;
    if (cowork !== undefined && cowork !== null) {
        if (typeof cowork !== 'object' || Array.isArray(cowork)) {
            issues.errors.push({ field: 'cowork', message: 'must be an object' });
        } else {
            if (cowork.enabled !== undefined && typeof cowork.enabled !== 'boolean') {
                issues.errors.push({ field: 'cowork.enabled', message: 'must be true or false' });
            }
            const groups = cowork.tools;
            if (groups !== undefined && groups !== null) {
                if (typeof groups !== 'object' || Array.isArray(groups)) {
                    issues.errors.push({ field: 'cowork.tools', message: 'must be an object' });
                } else {
                    for (const [group, value] of Object.entries(groups)) {
                        if (group !== 'read' && group !== 'write' && group !== 'shell') {
                            issues.errors.push({ field: `cowork.tools.${group}`, message: 'is not a Cowork tool group (read, write, shell)' });
                        } else if (value !== undefined && typeof value !== 'boolean') {
                            issues.errors.push({ field: `cowork.tools.${group}`, message: 'must be true or false' });
                        }
                    }
                }
            }
            validateCoworkNetwork(cowork.network, issues);
        }
    }

    const background = config.backgroundSubagents;
    if (background !== undefined && background !== null) {
        if (typeof background !== 'object' || Array.isArray(background)) {
            issues.errors.push({ field: 'backgroundSubagents', message: 'must be an object' });
        } else {
            if (background.enabled !== undefined && typeof background.enabled !== 'boolean') {
                issues.errors.push({ field: 'backgroundSubagents.enabled', message: 'must be true or false' });
            }
            checkNumber(issues, 'backgroundSubagents.maxConcurrent', background.maxConcurrent, { min: 1, max: 50, integer: true });
            checkNumber(issues, 'backgroundSubagents.maxPerSession', background.maxPerSession, { min: 1, max: 500, integer: true });
            checkNumber(issues, 'backgroundSubagents.maxDepth', background.maxDepth, { min: 1, max: 5, integer: true });
            if (background.instructions !== undefined && typeof background.instructions !== 'string') {
                issues.errors.push({ field: 'backgroundSubagents.instructions', message: 'must be text' });
            }
        }
    }

    const sandbox = config.sandbox;
    if (sandbox?.enabled) {
        if (sandbox.mode !== undefined && !SANDBOX_MODES.includes(sandbox.mode)) {
            issues.errors.push({ field: 'sandbox.mode', message: 'must be one of: session, ephemeral, instance' });
        }
        if (resolveSandboxMode(sandbox.mode) === 'instance') {
            if (typeof sandbox.instanceId !== 'string' || !sandbox.instanceId.trim()) {
                issues.errors.push({ field: 'sandbox.instanceId', message: 'Pick the persistent sandbox this agent works in' });
            } else if (!SANDBOX_INSTANCE_ID.test(sandbox.instanceId)) {
                issues.errors.push({ field: 'sandbox.instanceId', message: 'is not a sandbox id' });
            }
        } else if (sandbox.instanceId !== undefined && typeof sandbox.instanceId !== 'string') {
            issues.errors.push({ field: 'sandbox.instanceId', message: 'must be a string' });
        }
        for (const issue of validateSeedFiles(sandbox.seedFiles)) issues.errors.push(issue);
        checkNumber(issues, 'sandbox.commandTimeoutSec', sandbox.commandTimeoutSec, { min: 1, max: 600, integer: true });
        checkNumber(issues, 'sandbox.retentionHours', sandbox.retentionHours, { min: 1, max: 24 * 30, integer: true });
        checkNumber(issues, 'sandbox.resources.cpuCores', sandbox.resources?.cpuCores, { min: 0, exclusiveMin: true, max: 64 });
        checkNumber(issues, 'sandbox.resources.memoryMb', sandbox.resources?.memoryMb, { min: 128, max: 262_144, integer: true });
        checkNumber(issues, 'sandbox.resources.diskMb', sandbox.resources?.diskMb, { min: 256, max: 262_144, integer: true });
        const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
        for (const [group, map] of [['env', sandbox.env], ['secrets', sandbox.secrets]] as const) {
            for (const key of Object.keys(map ?? {})) {
                if (!envName.test(key)) {
                    issues.errors.push({ field: `sandbox.${group}.${key}`, message: 'must be a valid environment variable name (letters, digits, _)' });
                }
            }
        }
        const clash = Object.keys(sandbox.env ?? {}).filter((key) => key in (sandbox.secrets ?? {}));
        if (clash.length > 0) {
            issues.errors.push({ field: 'sandbox.secrets', message: `Defined both as a variable and a secret: ${clash.join(', ')}` });
        }
        if (sandbox.preview?.enabled) {
            checkNumber(issues, 'sandbox.preview.linkTtlHours', sandbox.preview.linkTtlHours, { min: 1, max: 168 });
            checkNumber(issues, 'sandbox.preview.keepAliveMinutes', sandbox.preview.keepAliveMinutes, { min: 5, max: 24 * 60, integer: true });
            // A persistent sandbox's network is its own; the agent's switch does not apply to it.
            if (sandbox.blockNetwork && resolveSandboxMode(sandbox.mode) !== 'instance') {
                issues.warnings.push({
                    field: 'sandbox.preview',
                    message: 'Preview links do not work while the sandbox network is blocked',
                });
            }
            if (sandbox.tools?.exec === false && sandbox.tools?.code === false) {
                issues.warnings.push({
                    field: 'sandbox.preview',
                    message: 'Preview is on, but the agent has no tool to start a server (commands and code are both off)',
                });
            }
        }
        if (sandbox.tools && sandbox.tools.exec === false && sandbox.tools.code === false && sandbox.tools.files === false) {
            issues.warnings.push({ field: 'sandbox.tools', message: 'Sandbox access is on but every sandbox tool is off' });
        }
    }

    const hitl = validateHitlConfig(config);
    issues.errors.push(...hitl.errors);
    issues.warnings.push(...hitl.warnings);

    const memory = config.memory;
    const memoryStore = resolveAgentMemoryStore(memory);
    if (memory?.enabled && !memoryStore) {
        issues.errors.push({ field: 'memory.memoryStoreKey', message: 'Pick a memory store, or turn memory off' });
    }
    if (memory?.enabled && memoryStore?.ignoredStoreKeys.length) {
        issues.warnings.push({
            field: 'memory.mounts',
            message: `An agent uses one memory store; ${memoryStore.ignoredStoreKeys.map((k) => `"${k}"`).join(', ')} are no longer used`,
        });
    }
    const historyScope = memory?.history?.scope;
    if (historyScope !== undefined && historyScope !== 'conversation' && historyScope !== 'user') {
        issues.errors.push({ field: 'memory.history.scope', message: 'Conversation history scope must be "conversation" or "user"' });
    }

    (config.toolBindings ?? []).forEach((binding, index) => checkBindingShape(issues, `toolBindings[${index}]`, binding));

    const names = new Set<string>();
    (config.subagents ?? []).forEach((entry, index) => {
        const field = `subagents[${index}]`;
        if (!entry.name) {
            issues.errors.push({ field: `${field}.name`, message: 'A sub-agent needs a name' });
        } else if (!SUBAGENT_NAME_PATTERN.test(entry.name)) {
            // A warning, not an error: the Studio form slugs names to this shape, but agents written through the API or an
            // import may carry others (hyphens, capitals) and re-saving them must keep working.
            issues.warnings.push({ field: `${field}.name`, message: 'Use lowercase letters, digits and underscores for a sub-agent name' });
            names.add(entry.name);
        } else if (names.has(entry.name)) {
            issues.errors.push({ field: `${field}.name`, message: `Duplicate sub-agent name "${entry.name}"` });
        } else {
            names.add(entry.name);
        }
        if (!entry.header?.trim()) {
            issues.errors.push({ field: `${field}.header`, message: 'Say what the sub-agent does — the orchestrator picks it by this line' });
        }
        if (entry.kind === 'ref' && !entry.agentKey) {
            issues.errors.push({ field: `${field}.agentKey`, message: 'Pick the agent this sub-agent refers to' });
        }
        if (entry.kind === 'inline' && !entry.systemPrompt?.trim()) {
            issues.warnings.push({ field: `${field}.systemPrompt`, message: 'An inline sub-agent with no instructions' });
        }
        (entry.toolBindings ?? []).forEach((binding, bindingIndex) => {
            checkBindingShape(issues, `${field}.toolBindings[${bindingIndex}]`, binding);
            // The Media tools save into the session's Files bucket, which only the agent itself writes to.
            if (isMediaBinding(binding)) {
                issues.warnings.push({ field: `${field}.toolBindings[${bindingIndex}]`, message: 'A sub-agent is not given Media tools; give them to the agent itself' });
            }
        });
    });
    issues.errors.push(...subagentConfigIssues(config));

    return issues;
}

/** The shape the Studio form gives a sub-agent name (lowercase letters, digits, underscores). */
const SUBAGENT_NAME_PATTERN = /^[a-z0-9_]{1,48}$/;

/** Bounds of the skill policy limits; the Studio form already refuses below 1. */
export const SKILL_POLICY_LIMIT_MAX = 100;

function checkSkillPolicyShape(issues: Issues, config: IAgentConfig): void {
    const policy = config.skillPolicy as unknown;
    if (policy === undefined || policy === null) return;
    if (typeof policy !== 'object' || Array.isArray(policy)) {
        issues.errors.push({ field: 'skillPolicy', message: 'must be an object' });
        return;
    }
    const record = policy as Record<string, unknown>;
    for (const name of ['maxOpenSkills', 'maxBoundToolsPerSkill', 'maxBoundToolsTotal']) {
        checkNumber(issues, `skillPolicy.${name}`, record[name], { min: 1, max: SKILL_POLICY_LIMIT_MAX, integer: true });
    }
    checkEnum(issues, 'skillPolicy.disclosure', record.disclosure, new Set(['catalog', 'search']));
}

export const MAX_ADDITIONAL_MODELS = 10;

/** `additionalModels`: a list of at most 10 distinct models, none of them the main one. */
function checkAdditionalModelsShape(issues: Issues, config: IAgentConfig): void {
    const list = config.additionalModels;
    if (list === undefined || list === null) return;
    if (!Array.isArray(list)) {
        issues.errors.push({ field: 'additionalModels', message: 'must be a list' });
        return;
    }
    if (list.length > MAX_ADDITIONAL_MODELS) {
        issues.errors.push({ field: 'additionalModels', message: `An agent can offer at most ${MAX_ADDITIONAL_MODELS} additional models` });
    }
    const seen = new Set<string>();
    list.forEach((entry, index) => {
        const field = `additionalModels[${index}]`;
        const key = entry && typeof entry === 'object' && typeof entry.modelKey === 'string' ? entry.modelKey.trim() : '';
        if (!key) {
            issues.errors.push({ field: `${field}.modelKey`, message: 'Pick a model' });
            return;
        }
        if (key === config.modelKey) {
            issues.errors.push({ field: `${field}.modelKey`, message: `"${key}" is already the main model` });
        } else if (seen.has(key)) {
            issues.errors.push({ field: `${field}.modelKey`, message: `Model "${key}" is listed twice` });
        }
        seen.add(key);
        if (entry.label !== undefined && typeof entry.label !== 'string') issues.errors.push({ field: `${field}.label`, message: 'must be text' });
        if (entry.description !== undefined && typeof entry.description !== 'string') issues.errors.push({ field: `${field}.description`, message: 'must be text' });
    });
}

/** `citations`: on/off, or the mode with its options (see `citationSettings.ts`). */
function checkCitationsShape(issues: Issues, value: unknown): void {
    if (value === undefined || typeof value === 'boolean') return;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        issues.errors.push({ field: 'citations', message: 'must be true, false or { mode: "cited" | "retrieved" }' });
        return;
    }
    const settings = value as Record<string, unknown>;
    if (settings.mode !== 'cited' && settings.mode !== 'retrieved') {
        issues.errors.push({ field: 'citations.mode', message: 'must be one of: cited, retrieved' });
        return;
    }
    if (settings.include !== undefined && settings.include !== null) {
        if (!Array.isArray(settings.include)) {
            issues.errors.push({ field: 'citations.include', message: `must be a list of: ${RETRIEVED_SOURCE_FROM.join(', ')}` });
        } else {
            const unknown = settings.include.filter((item) => !(RETRIEVED_SOURCE_FROM as readonly unknown[]).includes(item));
            if (unknown.length > 0) {
                issues.errors.push({ field: 'citations.include', message: `Unknown source: ${unknown.map(String).join(', ')} (one of ${RETRIEVED_SOURCE_FROM.join(', ')})` });
            } else if (settings.mode === 'retrieved' && settings.include.length === 0) {
                issues.warnings.push({ field: 'citations.include', message: 'No source is listed: pick at least one' });
            }
        }
    }
    checkNumber(issues, 'citations.maxPerSource', settings.maxPerSource, { min: 1, max: MAX_PER_SOURCE_LIMIT, integer: true });
    if (settings.markCited !== undefined && settings.markCited !== null && typeof settings.markCited !== 'boolean') {
        issues.errors.push({ field: 'citations.markCited', message: 'must be true or false' });
    }
}

function checkBindingShape(issues: Issues, field: string, binding: IAgentToolBinding): void {
    if (!binding || typeof binding !== 'object') {
        issues.errors.push({ field, message: 'Invalid tool binding' });
        return;
    }
    if (binding.source !== 'tool' && binding.source !== 'mcp' && binding.source !== 'system' && binding.source !== 'flow') {
        issues.errors.push({ field: `${field}.source`, message: 'must be one of: tool, mcp, system, flow' });
        return;
    }
    if (!binding.sourceKey) issues.errors.push({ field: `${field}.sourceKey`, message: 'is required' });
    if (binding.source === 'system') {
        if (!SYSTEM_TOOLS.has(binding.sourceKey)) {
            issues.errors.push({ field: `${field}.sourceKey`, message: `Unknown system tool "${binding.sourceKey}"` });
        } else if (binding.sourceKey === 'browser_use' && typeof binding.config?.browserId !== 'string') {
            issues.errors.push({ field: `${field}.config.browserId`, message: 'Pick the browser the agent should use' });
        } else if (binding.sourceKey === 'crawler' && typeof binding.config?.crawlerKey !== 'string') {
            issues.errors.push({ field: `${field}.config.crawlerKey`, message: 'Pick the crawler the agent should fetch pages with' });
        } else if (binding.sourceKey === 'web_search') {
            const safeSearch = binding.config?.safeSearch;
            if (safeSearch !== undefined && safeSearch !== null && !webSearchSafeSearchOf(safeSearch)) {
                issues.errors.push({ field: `${field}.config.safeSearch`, message: 'must be one of: off, moderate, strict' });
            }
            checkNumber(issues, `${field}.config.maxResults`, binding.config?.maxResults, { min: 1, max: WEB_SEARCH_MAX_RESULTS, integer: true });
        } else if (binding.sourceKey === MEDIA_SOURCE_KEY) {
            issues.errors.push(...checkMediaBindingShape(field, binding));
        } else if (binding.sourceKey === 'channel') {
            const names = Array.isArray(binding.toolNames) ? binding.toolNames : [];
            if (names.length === 0) {
                issues.errors.push({ field: `${field}.toolNames`, message: 'Select at least one channel tool' });
            } else {
                const unknown = names.filter((name) => !isChannelToolName(name));
                if (unknown.length > 0) {
                    issues.errors.push({ field: `${field}.toolNames`, message: `Unknown channel tool: ${unknown.join(', ')} (one of ${CHANNEL_TOOL_NAMES.join(', ')})` });
                }
            }
        }
        return;
    }
    if (binding.source === 'flow') {
        checkFlowBindingShape(issues, field, binding);
        return;
    }
    if (!Array.isArray(binding.toolNames) || binding.toolNames.length === 0) {
        issues.errors.push({ field: `${field}.toolNames`, message: 'Select at least one action' });
    }
}

/** A model-visible tool name: what OpenAI-style function calling accepts (letters, digits, `_`, `-`; at most 64). */
const FLOW_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Longest a flow tool call may wait for its run before answering `running`. */
const FLOW_TOOL_MAX_WAIT_MS = 300_000;

/** A binding whose source is `flow`: `sourceKey` = flow key, `toolNames[0]` = the tool name the model sees. */
function checkFlowBindingShape(issues: Issues, field: string, binding: IAgentToolBinding): void {
    const name = Array.isArray(binding.toolNames) ? binding.toolNames[0] : undefined;
    if (typeof name !== 'string' || !FLOW_TOOL_NAME.test(name)) {
        issues.errors.push({
            field: `${field}.toolNames`,
            message: 'A flow tool needs a name of letters, digits, "_" or "-" (at most 64 characters)',
        });
    } else if ((binding.toolNames?.length ?? 0) > 1) {
        issues.warnings.push({ field: `${field}.toolNames`, message: 'A flow binding exposes one tool; only the first name is used' });
    }
    const config = binding.config;
    if (config === undefined || config === null) return;
    if (typeof config !== 'object' || Array.isArray(config)) {
        issues.errors.push({ field: `${field}.config`, message: 'must be an object' });
        return;
    }
    checkEnum(issues, `${field}.config.version`, config.version as string | undefined, FLOW_VERSIONS);
    if (config.description !== undefined && typeof config.description !== 'string') {
        issues.errors.push({ field: `${field}.config.description`, message: 'must be text' });
    }
    checkNumber(issues, `${field}.config.waitMs`, config.waitMs as number | undefined, { min: 0, max: FLOW_TOOL_MAX_WAIT_MS, integer: true });
}

const FLOW_VERSIONS = new Set(['published', 'draft']);

/** A FlowBase agent: no model loop, so the only required piece is the flow that answers each turn. */
function checkFlowAgentShape(issues: Issues, config: IAgentConfig): void {
    const flow = config.flow;
    if (!flow || typeof flow !== 'object') {
        issues.errors.push({ field: 'flow.entryFlowId', message: 'Pick the flow that handles each conversation turn' });
        return;
    }
    if (typeof flow.entryFlowId !== 'string' || flow.entryFlowId.trim() === '') {
        issues.errors.push({ field: 'flow.entryFlowId', message: 'Pick the flow that handles each conversation turn' });
    }
    checkEnum(issues, 'flow.version', flow.version, FLOW_VERSIONS);
}

function hasPrice(pricing: { inputTokenPer1M?: number; outputTokenPer1M?: number } | undefined | null): boolean {
    return (pricing?.inputTokenPer1M ?? 0) > 0 || (pricing?.outputTokenPer1M ?? 0) > 0;
}

/**
 * The shape checks plus everything that needs the database: every key the
 * config names must resolve, in this project, to something usable.
 */
export async function validateAgentConfig(input: {
    tenantDbName: string;
    projectId: string;
    config: IAgentConfig;
    /** The agent being saved, so a sub-agent that references it can be caught. */
    agentKey?: string;
    /**
     * The agent being saved, so its own MCP servers and skills resolve (`IAgentResourceOwner`). Looked up from
     * `agentKey` when not given; a new agent has none.
     */
    agentId?: string;
    /** For the license-gated parts (sandbox access). */
    tenantId?: string;
    /** The config stored now, when this saves over one: a retention setting it does not raise is not refused. */
    previous?: IAgentConfig;
}): Promise<AgentConfigValidation> {
    const { config, projectId } = input;
    const issues = validateAgentConfigShape(config);
    // Session files are `jobs` data (src/lib/retention/targets.ts, `session_files`): kept no longer than that class's
    // cap (the deployment's, and the plan's when the tenant is known). A value saved before the cap stays saveable; the
    // session-file sweep cuts what it keeps to the cap in force.
    const attachmentDays = config.attachments?.retentionDays;
    if (typeof attachmentDays === 'number') {
        const message = entityDaysAboveCap(
            'jobs',
            attachmentDays,
            input.tenantId ? await licensedPlanCaps(input.tenantId) : null,
            input.previous?.attachments?.retentionDays,
        );
        if (message) issues.errors.push({ field: 'attachments.retentionDays', message });
    }
    if (config.kind === 'external') return issues;
    if (config.kind === 'flow') {
        if (issues.errors.length === 0 && input.tenantId) await checkEntryFlow(issues, input.tenantDbName, input.tenantId, projectId, config);
        return issues;
    }

    const db = await getDatabase();
    await db.switchToTenant(input.tenantDbName);
    const agentId = input.agentId
        ?? (input.agentKey ? (await db.findAgentByKey(input.agentKey, projectId).catch(() => null))?._id?.toString() : undefined);

    const checkModel = async (field: string, key: string, requirePrice: boolean) => {
        const model = await db.findModelByKey(key, projectId).catch(() => null);
        if (!model) {
            issues.errors.push({ field, message: `Model "${key}" does not exist in this project` });
            return;
        }
        if (model.category !== 'llm') {
            issues.errors.push({ field, message: `Model "${key}" is a ${model.category} model, not a chat model` });
        }
        if (requirePrice && !hasPrice(model.pricing)) {
            issues.errors.push({
                field: 'runtime.limits.maxCostUsd',
                message: `Model "${key}" has no pricing, so a cost limit cannot be measured — add prices in the Model Hub or remove the limit`,
            });
        }
    };
    const checkKnowledge = async (field: string, key: string) => {
        if (!(await resolveAgentKnowledgeModule(input.tenantDbName, key, projectId).catch(() => null))) {
            issues.errors.push({ field, message: `Knowledge engine "${key}" does not exist in this project` });
        }
    };

    if (config.sandbox?.enabled && input.tenantId) {
        const availability = await resolveSandboxAvailability(input.tenantId);
        if (!availability.available) {
            issues.errors.push({
                field: 'sandbox.enabled',
                message: availability.reason === 'license'
                    ? packageUpgradeMessage('sandbox access')
                    : notInInstallationMessage('the sandbox'),
            });
        } else if (resolveSandboxMode(config.sandbox.mode) === 'instance') {
            // The machine is an existing one: its template is its own, and it must be a persistent
            // sandbox of THIS project (the shape check has already asked for an id).
            const instanceId = config.sandbox.instanceId?.trim();
            const describe = availability.runner.describeInstance;
            if (instanceId && !describe) {
                issues.errors.push({ field: 'sandbox.instanceId', message: 'This sandbox module cannot attach an agent to an existing sandbox' });
            } else if (instanceId && describe) {
                const found = await describe.call(availability.runner, {
                    tenantDbName: input.tenantDbName,
                    tenantId: input.tenantId,
                    projectId,
                    agentKey: input.agentKey ?? '',
                }, instanceId).catch(() => undefined);
                if (found === null) {
                    issues.errors.push({ field: 'sandbox.instanceId', message: `Sandbox "${instanceId}" does not exist in this project` });
                } else if (found && !found.persist) {
                    issues.errors.push({ field: 'sandbox.instanceId', message: `Sandbox "${found.name}" is not persistent — an agent can only be given a persistent sandbox` });
                }
            }
        } else if (!config.sandbox.templateKey?.trim()) {
            // No implicit default: built-in templates are only created by the
            // explicit "Seed defaults" action, so an unset key could resolve
            // to nothing (or to whatever template happens to be first).
            issues.errors.push({ field: 'sandbox.templateKey', message: 'Pick a sandbox template for this agent' });
        } else {
            const templates = await availability.runner.listTemplates(input.tenantDbName, input.tenantId).catch(() => null);
            if (templates && !templates.some((template) => template.key === config.sandbox!.templateKey)) {
                issues.errors.push({ field: 'sandbox.templateKey', message: `Sandbox template "${config.sandbox.templateKey}" does not exist` });
            }
        }
    }

    // Session files need a bucket that can take a file: it exists in this project, is
    // active, and its provider exists, is assigned here and is active.
    // (the Media tools save into it too: a bucket named for them must work, though none is required)
    const filesBucketKey = (config.attachments?.enabled === true || config.attachments?.outputs?.enabled === true || mediaUsesBucket(mediaBindingOf(config.toolBindings)))
        && typeof config.attachments?.bucketKey === 'string'
        ? config.attachments.bucketKey.trim()
        : '';
    if (filesBucketKey && input.tenantId) {
        const inspection = await inspectFileBucket(db, input.tenantId, projectId, filesBucketKey).catch(() => null);
        if (inspection && !inspection.usable) {
            issues.errors.push({
                field: 'attachments.bucketKey',
                message: `${inspection.message.charAt(0).toUpperCase()}${inspection.message.slice(1)}`,
            });
        }
    }

    // The model OCR reads uploads with must exist in this project and be able to read documents (an OCR model or a
    // vision model). Only checked when OCR is on: a model left over from switching it off blocks nothing.
    const ocrModelKey = typeof config.attachments?.ocr?.modelKey === 'string' ? config.attachments.ocr.modelKey.trim() : '';
    if (ocrModelKey && config.attachments?.ocr?.mode !== 'off' && !issues.errors.some((issue) => issue.field === 'attachments.ocr')) {
        const { validateOcrModelRef } = await import('@/lib/services/extraction');
        const problem = await validateOcrModelRef({ tenantDbName: input.tenantDbName, tenantId: input.tenantId ?? '', projectId }, ocrModelKey)
            .catch((error: unknown) => `The OCR model "${ocrModelKey}" could not be checked: ${error instanceof Error ? error.message : String(error)}`);
        if (problem) issues.errors.push({ field: 'attachments.ocr.modelKey', message: problem });
    }

    const wantsCost = isNumber(config.runtime?.limits?.maxCostUsd) && config.runtime!.limits!.maxCostUsd! > 0;
    if (config.modelKey) await checkModel('modelKey', config.modelKey, wantsCost);
    for (const [index, entry] of (config.additionalModels ?? []).entries()) {
        const key = typeof entry?.modelKey === 'string' ? entry.modelKey.trim() : '';
        if (!key || key === config.modelKey) continue; // the shape pass reported it
        const field = `additionalModels[${index}].modelKey`;
        await checkModel(field, key, wantsCost);
        const model = await db.findModelByKey(key, projectId).catch(() => null);
        if (!model || model.category !== 'llm') continue;
        // A Dynamic LLM routes on its own rules; only a plain model can be known to lack a capability.
        if (model.supportsToolCalls === false && ((config.toolBindings?.length ?? 0) > 0 || hasKnowledgeConfigured(config))) {
            issues.warnings.push({ field, message: `Model "${key}" does not support tool calls, but this agent uses tools` });
        }
        if (model.isMultimodal === false && config.attachments?.enabled === true) {
            issues.warnings.push({ field, message: `Model "${key}" does not accept images, but this agent takes attachments` });
        }
    }

    await checkMediaModels(issues, db, projectId, config);

    if (!config.systemPrompt && config.promptKey) {
        const prompt = await db.findPromptByKey(config.promptKey, projectId).catch(() => null);
        if (!prompt) issues.errors.push({ field: 'promptKey', message: `Prompt "${config.promptKey}" does not exist` });
    }
    if (config.knowledgeEngineKey) await checkKnowledge('knowledgeEngineKey', config.knowledgeEngineKey);
    if (config.knowledgeToolMode !== undefined && config.knowledgeToolMode !== 'combined' && config.knowledgeToolMode !== 'separate') {
        issues.errors.push({ field: 'knowledgeToolMode', message: 'knowledgeToolMode must be "combined" or "separate"' });
    }
    if (config.knowledgeBindings !== undefined && !Array.isArray(config.knowledgeBindings)) {
        issues.errors.push({ field: 'knowledgeBindings', message: 'knowledgeBindings must be an array' });
    }
    const seenKb = new Set<string>();
    for (const [index, binding] of (Array.isArray(config.knowledgeBindings) ? config.knowledgeBindings : []).entries()) {
        const field = `knowledgeBindings[${index}]`;
        const key = typeof binding?.key === 'string' ? binding.key.trim() : '';
        if (!key) { issues.errors.push({ field: `${field}.key`, message: 'Knowledge binding needs a key' }); continue; }
        if (seenKb.has(key)) { issues.errors.push({ field: `${field}.key`, message: `Knowledge engine "${key}" is bound twice` }); continue; }
        seenKb.add(key);
        if (binding.topK !== undefined && !(Number.isInteger(binding.topK) && binding.topK >= 1 && binding.topK <= 50)) {
            issues.errors.push({ field: `${field}.topK`, message: 'topK must be an integer between 1 and 50' });
        }
        if (binding.minScore !== undefined && !(typeof binding.minScore === 'number' && binding.minScore >= 0 && binding.minScore <= 1)) {
            issues.errors.push({ field: `${field}.minScore`, message: 'minScore must be a number between 0 and 1' });
        }
        await checkKnowledge(`${field}.key`, key);
    }
    const memoryStore = config.memory?.enabled ? resolveAgentMemoryStore(config.memory) : undefined;
    if (memoryStore) {
        const field = config.memory?.mounts?.length ? 'memory.mounts[0].storeKey' : 'memory.memoryStoreKey';
        const store = await db.findMemoryStoreByKey(memoryStore.storeKey, projectId).catch(() => null);
        if (!store) issues.errors.push({ field, message: `Memory store "${memoryStore.storeKey}" does not exist` });
    }
    for (const key of config.skills ?? []) {
        const skill = await db.findSkillByKey(key, projectId).catch(() => null);
        if (!skill || !isUsableByAgent(skill, agentId)) issues.errors.push({ field: 'skills', message: `Skill "${key}" does not exist` });
        else if (skill.status !== 'active') issues.warnings.push({ field: 'skills', message: `Skill "${key}" is not active and is skipped` });
    }

    if (config.piiProtection) {
        const key = typeof config.piiProtection.policyKey === 'string' ? config.piiProtection.policyKey.trim() : '';
        if (!key) {
            issues.errors.push({ field: 'piiProtection.policyKey', message: 'Pick the PII policy that decides what the model never sees' });
        } else if (!(await db.findPiiPolicyByKey(key, projectId).catch(() => null))) {
            issues.errors.push({ field: 'piiProtection.policyKey', message: `PII policy "${key}" does not exist in this project` });
        }
    }

    const boundRecords: TrifectaWarningRecords = { tools: [], mcp: [] };
    await checkBindingReferences(issues, input.tenantDbName, input.tenantId, projectId, 'toolBindings', config.toolBindings, agentId, boundRecords);
    // Only a warning: private data + outside content + a way out, together, is what makes an agent open to prompt-injection data theft.
    if (config.kind === undefined || config.kind === 'native') {
        issues.warnings.push(...lethalTrifectaWarnings(config, boundRecords));
    }

    for (const [index, entry] of (config.subagents ?? []).entries()) {
        const field = `subagents[${index}]`;
        if (entry.modelKey) await checkModel(`${field}.modelKey`, entry.modelKey, false);
        if (entry.kind === 'ref' && entry.agentKey) {
            if (input.agentKey && entry.agentKey === input.agentKey) {
                issues.errors.push({ field: `${field}.agentKey`, message: 'An agent cannot delegate to itself' });
                continue;
            }
            const found = await db.findAgentByKey(entry.agentKey, projectId).catch(() => null);
            // A hidden agent a flow owns is not a delegation target (it is not addressable by key).
            const target = found && !found.owner ? found : null;
            if (!target) {
                issues.errors.push({ field: `${field}.agentKey`, message: `Agent "${entry.agentKey}" does not exist` });
            } else if (target.config?.kind === 'external') {
                issues.errors.push({ field: `${field}.agentKey`, message: `"${entry.agentKey}" is a connected agent and cannot run as a sub-agent` });
            } else if (target.config?.kind === 'flow') {
                issues.errors.push({ field: `${field}.agentKey`, message: `"${entry.agentKey}" is a FlowBase agent and cannot run as a sub-agent` });
            } else if (entry.agentVersion === undefined && (target.publishedVersion ?? null) === null) {
                issues.errors.push({ field: `${field}.agentKey`, message: `Agent "${entry.agentKey}" has no published version to delegate to` });
            } else if (input.agentKey && (target.config?.subagents ?? []).some((child) => child.kind === 'ref' && child.agentKey === input.agentKey)) {
                issues.errors.push({ field: `${field}.agentKey`, message: `"${entry.agentKey}" already delegates back to this agent (a cycle)` });
            } else if (target.status && target.status !== 'active') {
                // Nothing else on the platform runs an agent that is not active, and delegation is no exception:
                // a run skips this entry (and says so) until the agent is active again.
                issues.warnings.push({
                    field: `${field}.agentKey`,
                    message: `Agent "${entry.agentKey}" is not active (${target.status}), so this agent skips it when it delegates`,
                });
            } else {
                // A sub-agent is handed free text, never a set of values: a variable the referenced agent
                // requires can only come from a variable of the same name here. Read from the version a run
                // loads (the published one), not the draft being edited.
                const loaded = await resolveSubagentTarget(input.tenantDbName, projectId, entry);
                const missing = loaded.ok ? unsuppliableRequiredVariables(loaded.config.variables, config.variables) : [];
                if (missing.length > 0) {
                    const names = missing.map((name) => `"${name}"`).join(', ');
                    issues.warnings.push({
                        field: `${field}.agentKey`,
                        message: `Agent "${entry.agentKey}" requires the variable${missing.length > 1 ? 's' : ''} ${names}, which this agent does not declare: ${missing.length > 1 ? 'they stay' : 'it stays'} empty when it runs as a sub-agent`,
                    });
                }
            }
        }
        if (entry.knowledgeEngineKey) await checkKnowledge(`${field}.knowledgeEngineKey`, entry.knowledgeEngineKey);
        // A referenced agent's bindings were checked when it was saved; these are this agent's inline child's.
        await checkBindingReferences(issues, input.tenantDbName, input.tenantId, projectId, `${field}.toolBindings`, entry.toolBindings, agentId);
    }

    return issues;
}


const MEDIA_REQUIREMENT_WARNINGS: Record<MediaRequirement, string> = {
    bucket: 'This agent has no Files bucket, so what it makes cannot be saved or shown; when asked, the agent says why without calling the model',
    uploads: 'People cannot attach files to this agent (Files › Let people attach files), so there is nothing for it to read',
};

/**
 * The Media binding's models (they exist here, are of the kind's category and can do what the kind needs) and what each
 * kind that is on needs from the rest of the agent (warned, never refused: see `MediaRequirement`).
 */
async function checkMediaModels(issues: Issues, db: Awaited<ReturnType<typeof getDatabase>>, projectId: string, config: IAgentConfig): Promise<void> {
    const index = (config.toolBindings ?? []).findIndex(isMediaBinding);
    if (index < 0) return;
    const field = `toolBindings[${index}]`;
    // A binding the shape check refused is not looked into further.
    if (issues.errors.some((issue) => issue.field === field || issue.field.startsWith(`${field}.`))) return;
    const binding = config.toolBindings![index]!;
    const kinds = mediaKindsOf(binding);
    const files = resolveAttachmentsConfig(config.attachments);
    const facts = {
        hasBucket: Boolean(files.bucketKey),
        uploads: files.enabled && Boolean(files.bucketKey),
    };
    const warned = new Set<MediaRequirement>();
    for (const def of onMediaKinds(binding)) {
        const at = `${field}.config.kinds.${def.id}`;
        const modelKey = kinds[def.id]?.modelKey?.trim();
        if (modelKey) {
            const model = await db.findModelByKey(modelKey, projectId).catch(() => null);
            if (!model) {
                issues.errors.push({ field: `${at}.modelKey`, message: `Model "${modelKey}" does not exist in this project` });
            } else {
                let flags: Record<string, unknown> = {};
                try {
                    flags = (providerRegistry.getContract(model.providerDriver).capabilities ?? {}) as Record<string, unknown>;
                } catch { /* a driver this build does not know: no flags */ }
                const problem = mediaModelProblem(def, {
                    key: model.key,
                    category: model.category,
                    inputModalities: resolveModelCapabilities(model).inputModalities,
                    metadata: model.metadata,
                }, flags);
                if (problem) issues.errors.push({ field: `${at}.modelKey`, message: problem });
            }
        }
        for (const requirement of def.requires) {
            if (warned.has(requirement) || mediaRequirementMet(requirement, facts)) continue;
            warned.add(requirement);
            issues.warnings.push({ field: at, message: MEDIA_REQUIREMENT_WARNINGS[requirement] });
        }
    }
}

async function checkBindingReferences(
    issues: Issues,
    tenantDbName: string,
    tenantId: string | undefined,
    projectId: string,
    prefix: string,
    bindings: IAgentToolBinding[] | undefined,
    /** The agent being saved: its own MCP servers resolve. */
    agentId?: string,
    /** Receives the records the bindings resolved to (for the lethal-trifecta warning). */
    collect?: TrifectaWarningRecords,
): Promise<void> {
    for (const [index, binding] of (bindings ?? []).entries()) {
        const field = `${prefix}[${index}]`;
        if (!binding?.sourceKey) continue;
        if (binding.source === 'system' && binding.sourceKey === 'crawler') {
            const crawlerKey = binding.config?.crawlerKey;
            if (typeof crawlerKey !== 'string' || !tenantId) continue;
            const crawler = await getCrawler({ tenantDbName, tenantId, projectId }, crawlerKey).catch(() => null);
            if (!crawler) {
                issues.errors.push({ field: `${field}.config.crawlerKey`, message: `Crawler "${crawlerKey}" does not exist in this project` });
            } else if (crawler.status !== 'active') {
                issues.errors.push({ field: `${field}.config.crawlerKey`, message: `Crawler "${crawlerKey}" is not active` });
            } else if (crawlerHasCredentials(crawler.http) && !crawlerHasHostScope(crawler)) {
                // The model picks the URL: credentials may only ride along to hosts the crawler is pinned to.
                issues.errors.push({ field: `${field}.config.crawlerKey`, message: `Crawler "${crawlerKey}" has credentials but no seed URLs or allow list, so an agent cannot use it to fetch pages` });
            }
        } else if (binding.source === 'tool') {
            // Resolved exactly as the runtime resolves it (`buildBoundTools`):
            // this project's row, else the tenant-wide one — never another project's.
            const tool = await resolveAgentBindingTool(tenantDbName, binding.sourceKey, projectId).catch(() => null);
            if (!tool) {
                issues.errors.push({ field, message: `Tool "${binding.sourceKey}" does not exist in this project` });
                continue;
            }
            if (tool.status !== 'active') issues.errors.push({ field, message: `Tool "${binding.sourceKey}" is not active` });
            collect?.tools.push({
                key: binding.sourceKey,
                type: tool.type,
                upstreamAuthType: tool.upstreamAuth?.type,
                ...(tool.upstreamAuth?.type === 'connector' ? { managedBy: { kind: 'connector' } } : {}),
                // A custom MCP tool's `trustServerHints` lives here (`toolHintsTrusted`).
                ...(tool.metadata ? { metadata: tool.metadata as Record<string, unknown> } : {}),
                actions: tool.actions,
            });
            // `*` ("All tools") names no action: whatever the tool has when a run starts is bound.
            if (bindsAllTools(binding)) continue;
            for (const name of binding.toolNames ?? []) {
                if (!tool.actions.some((action) => action.key === name || action.name === name)) {
                    issues.errors.push({ field: `${field}.toolNames`, message: `Tool "${binding.sourceKey}" has no action "${name}"` });
                }
            }
        } else if (binding.source === 'flow') {
            if (!tenantId) continue;
            await checkFlowReference(issues, field, tenantDbName, tenantId, projectId, { key: binding.sourceKey }, binding.config?.version === 'draft' ? 'draft' : 'published', 'tool');
        } else if (binding.source === 'mcp') {
            const server = await resolveAgentBindingMcpServer(tenantDbName, binding.sourceKey, projectId, agentId).catch(() => null);
            if (!server) {
                issues.errors.push({ field, message: `MCP server "${binding.sourceKey}" does not exist in this project` });
                continue;
            }
            if (server.status !== 'active') issues.errors.push({ field, message: `MCP server "${binding.sourceKey}" is not active` });
            collect?.mcp.push({
                key: binding.sourceKey,
                sourceType: resolveSourceType(server),
                // As `/api/mcp` serves it, so the save check and the builder read the server's hints alike.
                hintsTrusted: serverHintsTrusted({ sourceType: resolveSourceType(server), metadata: server.metadata }),
                upstreamAuth: { type: server.upstreamAuth?.type },
                toolAnnotations: getToolAnnotationOverrides(server),
                tools: server.tools,
                metadata: server.metadata,
                disabledTools: getDisabledToolNames(server),
            });
            // `*` ("All tools") names no tool: the server's enabled tools when a run starts are bound (none yet is fine:
            // a server that signs in per person lists its tools only once someone connected).
            if (bindsAllTools(binding)) continue;
            const disabled = new Set(getDisabledToolNames(server));
            for (const name of binding.toolNames ?? []) {
                if (!server.tools.some((tool) => tool.name === name)) {
                    issues.errors.push({ field: `${field}.toolNames`, message: `MCP server "${binding.sourceKey}" has no tool "${name}"` });
                } else if (disabled.has(name)) {
                    issues.warnings.push({ field: `${field}.toolNames`, message: `Tool "${name}" is disabled on MCP server "${binding.sourceKey}" and is skipped` });
                }
            }
        }
    }
}

/**
 * A flow an agent points at must exist in this project. A flow without a published version
 * still saves (the draft can be published afterwards) but warns, because a run of it fails until then.
 */
async function checkFlowReference(
    issues: Issues,
    field: string,
    tenantDbName: string,
    tenantId: string,
    projectId: string,
    ref: { id?: string; key?: string },
    wanted: 'published' | 'draft',
    role: 'tool' | 'entry',
): Promise<void> {
    const label = ref.key ?? ref.id ?? '';
    const host = getFlowsHost();
    if (!host) {
        // Flows are not part of this edition: an entry flow cannot answer, a flow tool is ignored at run time.
        if (role === 'entry') issues.errors.push({ field, message: notInInstallationMessage('Flows') });
        else issues.warnings.push({ field, message: `Flow "${label}" is ignored. ${notInInstallationMessage('Flows')}` });
        return;
    }
    const flow = await host.describeFlow({ tenantDbName, tenantId, projectId }, ref).catch(() => null);
    if (!flow) {
        issues.errors.push({ field, message: `Flow "${label}" does not exist in this project` });
        return;
    }
    if (flow.status !== 'active') {
        issues.errors.push({ field, message: `Flow "${label}" is archived` });
        return;
    }
    if (wanted === 'published' && !flow.hasPublished) {
        issues.warnings.push({ field, message: `Flow "${label}" has no published version yet, so ${role === 'tool' ? 'the tool fails' : 'the agent cannot answer'} until it is published` });
    }
    if (role === 'entry' && flow.surface && flow.surface !== 'conversation') {
        issues.warnings.push({ field, message: `Flow "${label}" is a headless flow: it cannot reply in the chat. Use a conversation flow` });
    }
}

async function checkEntryFlow(issues: Issues, tenantDbName: string, tenantId: string, projectId: string, config: IAgentConfig): Promise<void> {
    const flow = config.flow;
    if (!flow) return;
    await checkFlowReference(issues, 'flow.entryFlowId', tenantDbName, tenantId, projectId, { id: flow.entryFlowId }, flow.version === 'draft' ? 'draft' : 'published', 'entry');
}

/** The 400 body for a config that failed validation: the first error, and how many more there are. */
export function invalidConfigBody(result: AgentConfigValidation) {
    const [first, ...rest] = result.errors;
    const summary = first ? `${first.field}: ${first.message}${rest.length > 0 ? ` (and ${rest.length} more)` : ''}` : '';
    return {
        error: `Invalid agent config — ${summary}`,
        ...(first?.field.startsWith('callback') ? { type: 'invalid_callback', code: 'invalid_callback' } : {}),
        validation: result,
    };
}
