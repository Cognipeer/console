/**
 * Translates the persisted `IAgentConfig.runtime` / `structuredOutput` blocks
 * into the agent-sdk option fragment the runtime passes to `createSmartAgent`.
 *
 * Two callers share this module on purpose:
 *   - `agentService` — builds the live agent
 *   - `agentCodegen` — emits the same options as source code
 *
 * so an exported project behaves like the agent that produced it. Anything the
 * console decides implicitly (tracing sink, plugins, bound tools) is NOT here;
 * this module only covers knobs an operator can set.
 *
 * Every default below is the value the module hard-coded before these knobs
 * existed, so an agent with no `runtime` block produces a byte-identical
 * option object.
 */

import { z, type ZodTypeAny } from 'zod';
import type { SmartAgentOptions } from '@cognipeer/agent-sdk';

import type {
    AgentResponseFormat,
    IAgentConfig,
    IAgentLimits,
    IAgentRuntimeConfig,
    IAgentStructuredOutput,
} from '@/lib/database/provider/types.domain';

export const CONSOLE_AGENT_DEFAULTS = {
    runtimeProfile: 'balanced' as const,
    maxToolCalls: 12,
    maxContextTokens: 48_000,
    summaryTriggerTokens: 32_000,
    summaryMaxTokens: 48_000,
    summaryPromptMaxTokens: 8_000,
    toolResponsePolicy: 'summarize_archive' as const,
    maxToolResponseChars: 80_000,
    maxToolResponseTokens: 20_000,
    /** knowledge_search results are the answer's evidence — never compacted. */
    toolResponseRetentionByTool: { knowledge_search: 'keep_full' } as Record<
        string,
        'keep_full' | 'keep_structured' | 'summarize_archive' | 'drop'
    >,
} as const;

/**
 * `runtime.context.lastTurnsToKeep` left empty keeps every turn: the token limits and summarization alone bound the
 * context. The SDK has no value for "all" (0 keeps nothing), so a turn count no conversation reaches stands for it.
 */
export const ALL_TURNS = 1_000_000;

/**
 * The SDK also reads memory facts by `lastTurnsToKeep` (`readMemoryFacts`: that many with `recent_only` / `semantic`,
 * half of it from each source with `hybrid`, plus the new facts after a summary). With every turn kept that would be
 * every fact of the scope, so memory reads keep the count they had when 10 turns were the default.
 */
export const MEMORY_READ_LIMIT = 10;

/**
 * The number of memory facts to read for a limit the SDK asked. The SDK derives it from `lastTurnsToKeep`: the window
 * itself (`ALL_TURNS`), half of it for each source of a `hybrid` read (`ALL_TURNS / 2`), each plus the facts a summary
 * just wrote (`+ stable_facts.length`). The window part becomes `MEMORY_READ_LIMIT` (or half of it); what is added on
 * top is kept, so the facts a summary wrote are read back with the others.
 */
export function memoryReadLimit(requested: number | undefined): number | undefined {
    const half = ALL_TURNS / 2;
    if (requested === undefined || requested < half) return requested;
    if (requested >= ALL_TURNS) return MEMORY_READ_LIMIT + (requested - ALL_TURNS);
    return Math.max(3, Math.ceil(MEMORY_READ_LIMIT / 2)) + (requested - half);
}

/**
 * Shape handed to `createSmartAgent`, minus everything the console injects
 * (model, tools, plugins, tracing sink). Derived from the SDK's own option type
 * so a knob that changes shape upstream fails the build here instead of at run
 * time.
 */
export type ResolvedAgentRuntimeOptions = Pick<
    SmartAgentOptions,
    | 'runtimeProfile'
    | 'planning'
    | 'limits'
    | 'summarization'
    | 'context'
    | 'toolResponses'
    | 'contextPilot'
    | 'reasoning'
    | 'subagentPolicy'
>;

function positive(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Drops keys whose value is undefined so an absent knob stays absent on the wire. */
function compact<T extends Record<string, unknown>>(input: T): T {
    const out = {} as T;
    for (const [key, value] of Object.entries(input)) {
        if (value !== undefined) (out as Record<string, unknown>)[key] = value;
    }
    return out;
}

function resolveLimits(runtime: IAgentRuntimeConfig | undefined): IAgentLimits {
    const limits = runtime?.limits ?? {};
    return compact({
        maxToolCalls: positive(limits.maxToolCalls, CONSOLE_AGENT_DEFAULTS.maxToolCalls),
        maxContextTokens: positive(limits.maxContextTokens, CONSOLE_AGENT_DEFAULTS.maxContextTokens),
        maxParallelTools: limits.maxParallelTools,
        maxTotalOutputTokens: limits.maxTotalOutputTokens,
        maxCostUsd: limits.maxCostUsd,
        maxWallClockMs: limits.maxWallClockMs,
    });
}

/**
 * Only `reflection` is read from `runtime.reasoning`: effort, budget and the
 * thinking switches live next to the model now (`config.reasoningEffort`, see
 * agentReasoning.ts) and reach the provider through the native model, not the
 * SDK loop. `reflection` is OFF by default in console: only an explicit `true`
 * leaves it to the SDK profile default (on); absent or `false` disables it.
 */
function resolveReasoning(runtime: IAgentRuntimeConfig | undefined) {
    if (runtime?.reasoning?.reflection === true) return undefined;
    return { enabled: true, reflection: false as const };
}

// Memory is resolved separately, in `agentMemoryAdapter.ts` — it needs a real
// `MemoryStore` instance (backed by console's own Memory module) that this
// pure, config-only function has no way to construct, and it moved to its
// own tab (`IAgentConfig.memory`) rather than living under `runtime`.

/**
 * A recovered turn reaches the SDK as input state, and the SDK trims input history to the last
 * `lastTurnsToKeep` turns, counting each assistant step as a turn while the conversation has
 * fewer user messages than that. The turn's own first steps would drop out of what the model is
 * shown, and a step that acted (a ticket, an email) could be taken again. Keeps the whole turn,
 * plus the message before it; token limits and summarization still bound the context.
 */
export function keepRecoveredTurn(options: ResolvedAgentRuntimeOptions, turnSteps: number): ResolvedAgentRuntimeOptions {
    const configured = options.context?.lastTurnsToKeep ?? ALL_TURNS;
    if (turnSteps < configured) return options;
    return { ...options, context: { ...options.context, lastTurnsToKeep: turnSteps + 1 } };
}

/** A model's own window as Model Hub knows it (`resolveModelCapabilities`); either value may be unknown. */
export interface ModelWindow {
    contextWindow?: number;
    maxOutputTokens?: number;
}

/**
 * The least context a fitted agent can work with: room for a system prompt and a question. A window that leaves less
 * once the answer and the tool definitions have their room is refused (ModelWindowTooSmallError), never overrun.
 */
export const MIN_FITTED_CONTEXT_TOKENS = 512;

/** The model's window leaves too little room for the conversation; the agent runtime maps it to a 409 (agentErrors.ts). */
export class ModelWindowTooSmallError extends Error {
    readonly window: { total: number; answer: number; tools: number; room: number };

    constructor(window: { total: number; answer: number; tools: number; room: number }) {
        super(
            `The model's context window (${window.total} tokens) is too small for this agent: after ${window.answer} tokens `
            + `kept for the answer and about ${window.tools} for its tool definitions, ${Math.max(0, window.room)} are left `
            + `for the conversation, and at least ${MIN_FITTED_CONTEXT_TOKENS} are needed. Use a model with a larger window `
            + 'or give the agent fewer tools.',
        );
        this.name = 'ModelWindowTooSmallError';
        this.window = window;
    }
}

/** What the tool definitions sent with every model call weigh: their JSON, at four characters a token. */
export function toolDefinitionTokens(definitions: ReadonlyArray<unknown>): number {
    if (definitions.length === 0) return 0;
    try {
        return Math.ceil(JSON.stringify(definitions).length / 4);
    } catch {
        return 0;
    }
}

/**
 * Fits the context limits to a model whose window is known and too small for them, such as a small local or
 * on-device model. Without it the defaults (48K of context, summarizing from 32K, tool responses of up to 20K
 * tokens) build requests that a 32K or 4K model cannot take.
 *
 * The budget is the window less room for the answer, less the tool definitions sent with each call, less 5% for
 * the estimate. The answer's room is the model's longest answer, at most a quarter of the window. When the
 * configured context does not fit, it becomes the budget and the rest follows: summarization starts at two thirds,
 * the summary's prompt (sent to the same model) gets at most half, and one tool response at most a quarter.
 * Limits that already fit stay as configured; nothing is raised. The budget is never more than the room left: when
 * that is under MIN_FITTED_CONTEXT_TOKENS (a small window and many tools), the run is refused with
 * ModelWindowTooSmallError rather than sent requests the model cannot take.
 */
export function fitRuntimeToModelWindow(
    options: ResolvedAgentRuntimeOptions,
    window: ModelWindow,
    toolTokens = 0,
): ResolvedAgentRuntimeOptions {
    const total = window.contextWindow;
    if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) return options;
    const quarter = Math.floor(total / 4);
    const declared = window.maxOutputTokens;
    const answer = typeof declared === 'number' && declared > 0 ? Math.min(declared, quarter) : quarter;
    const tools = Number.isFinite(toolTokens) && toolTokens > 0 ? Math.ceil(toolTokens) : 0;
    const budget = total - answer - tools - Math.ceil(total * 0.05);
    const configured = options.limits?.maxContextTokens ?? CONSOLE_AGENT_DEFAULTS.maxContextTokens;
    if (configured <= budget) return options;
    if (budget < MIN_FITTED_CONTEXT_TOKENS) throw new ModelWindowTooSmallError({ total, answer, tools, room: budget });

    // `false` turns summarization off and `true` leaves it to the SDK profile: only a configured block is fitted.
    const summarization = options.summarization;
    const toolResponses = options.toolResponses ?? {};
    const toolResponseTokens = Math.min(
        toolResponses.maxToolResponseTokens ?? CONSOLE_AGENT_DEFAULTS.maxToolResponseTokens,
        Math.max(1, Math.floor(budget / 4)),
    );
    return {
        ...options,
        limits: { ...options.limits, maxContextTokens: budget },
        summarization: summarization && typeof summarization === 'object'
            ? {
                ...summarization,
                maxTokens: Math.min(summarization.maxTokens ?? budget, budget),
                summaryTriggerTokens: Math.min(summarization.summaryTriggerTokens ?? budget, Math.floor((budget * 2) / 3)),
                summaryPromptMaxTokens: Math.min(
                    summarization.summaryPromptMaxTokens ?? CONSOLE_AGENT_DEFAULTS.summaryPromptMaxTokens,
                    Math.floor(budget / 2),
                ),
            }
            : summarization,
        toolResponses: {
            ...toolResponses,
            maxToolResponseTokens: toolResponseTokens,
            maxToolResponseChars: Math.min(
                toolResponses.maxToolResponseChars ?? CONSOLE_AGENT_DEFAULTS.maxToolResponseChars,
                toolResponseTokens * 4,
            ),
        },
    };
}

/** The assistant steps of the turn in progress: those after the last user message. */
export function stepsOfTurnInProgress(messages: ReadonlyArray<{ role?: unknown }>): number {
    let steps = 0;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
        const role = messages[index].role;
        if (role === 'user') break;
        if (role === 'assistant') steps += 1;
    }
    return steps;
}

export function resolveAgentRuntimeOptions(config: IAgentConfig): ResolvedAgentRuntimeOptions {
    const runtime = config.runtime;
    const planning = runtime?.planning;
    const summarization = runtime?.summarization;
    const context = runtime?.context;
    const toolResponses = runtime?.toolResponses;
    const contextPilot = runtime?.contextPilot;
    const policy = config.subagentPolicy;

    const resolved: ResolvedAgentRuntimeOptions = {
        runtimeProfile: runtime?.profile ?? CONSOLE_AGENT_DEFAULTS.runtimeProfile,
        planning: compact({
            mode: planning?.mode ?? 'off',
            replanPolicy: planning?.replanPolicy ?? 'on_failure',
            everyNSteps: planning?.replanPolicy === 'every_n_steps' ? planning?.everyNSteps : undefined,
        }) as ResolvedAgentRuntimeOptions['planning'],
        limits: resolveLimits(runtime),
        summarization: {
            enable: summarization?.enable ?? true,
            maxTokens: positive(summarization?.maxTokens, CONSOLE_AGENT_DEFAULTS.summaryMaxTokens),
            summaryTriggerTokens: positive(
                summarization?.summaryTriggerTokens,
                CONSOLE_AGENT_DEFAULTS.summaryTriggerTokens,
            ),
            summaryPromptMaxTokens: positive(
                summarization?.summaryPromptMaxTokens,
                CONSOLE_AGENT_DEFAULTS.summaryPromptMaxTokens,
            ),
            integrityCheck: summarization?.integrityCheck ?? true,
            ...(summarization?.summaryMode ? { summaryMode: summarization.summaryMode } : {}),
        },
        context: {
            policy: context?.policy ?? 'hybrid',
            lastTurnsToKeep: positive(context?.lastTurnsToKeep, ALL_TURNS),
            toolResponsePolicy: context?.toolResponsePolicy ?? CONSOLE_AGENT_DEFAULTS.toolResponsePolicy,
        },
        toolResponses: {
            defaultPolicy: toolResponses?.defaultPolicy ?? CONSOLE_AGENT_DEFAULTS.toolResponsePolicy,
            toolResponseRetentionByTool: {
                ...CONSOLE_AGENT_DEFAULTS.toolResponseRetentionByTool,
                ...(toolResponses?.retentionByTool ?? {}),
            },
            maxToolResponseChars: positive(
                toolResponses?.maxToolResponseChars,
                CONSOLE_AGENT_DEFAULTS.maxToolResponseChars,
            ),
            maxToolResponseTokens: positive(
                toolResponses?.maxToolResponseTokens,
                CONSOLE_AGENT_DEFAULTS.maxToolResponseTokens,
            ),
        },
    };

    if (contextPilot?.enabled) {
        resolved.contextPilot = compact({
            enabled: true,
            excludeTools: contextPilot.excludeTools?.length ? contextPilot.excludeTools : undefined,
        }) as ResolvedAgentRuntimeOptions['contextPilot'];
    }

    const reasoning = resolveReasoning(runtime);
    if (reasoning) resolved.reasoning = reasoning;

    // `runtime.askUser` is deliberately NOT mapped to `humanInTheLoop`. The SDK
    // would add an `ask_user_question` tool and PAUSE the run on it — but no
    // console channel (sessions, the client API, A2A, triggers) can show the
    // question or resume with an answer, so the conversation stopped with an
    // empty reply and stayed stuck. Until a channel can answer, the agent is
    // never offered a question it cannot get answered.

    // Only meaningful when the agent actually has sub-agents; the caller decides
    // whether to pass it, but the resolved values live here so codegen matches.
    if (policy || (config.subagents?.length ?? 0) > 0) {
        resolved.subagentPolicy = {
            mode: policy?.mode ?? 'registry_only',
            maxDepth: positive(policy?.maxDepth, 2),
            maxChildCalls: positive(policy?.maxChildCalls, 8),
            maxParallel: positive(policy?.maxParallel, 3),
            childContextPolicy: policy?.childContextPolicy ?? 'scoped',
            allowAdhocTools: policy?.allowAdhocTools ?? false,
        };
    }

    return resolved;
}

// ── JSON Schema → zod ────────────────────────────────────────────────────

/**
 * Converts the draft-07 subset the structured-output editor can produce into a
 * zod schema. Anything unrecognised degrades to `z.any()` rather than throwing:
 * a half-written schema in the editor must not break the playground.
 */
export function jsonSchemaToZod(schema: unknown, strict = false, permissive = false): ZodTypeAny {
    if (!schema || typeof schema !== 'object') return z.any();
    const node = schema as Record<string, any>;

    if (Array.isArray(node.enum) && node.enum.length > 0) {
        const values = node.enum.filter((v: unknown) => typeof v === 'string') as string[];
        if (values.length === node.enum.length && values.length > 0) {
            return withDescription(z.enum(values as [string, ...string[]]), node);
        }
        // `enum: ["a", "b", null]` is a nullable enum, not a plain string.
        const nullCount = node.enum.length - values.length;
        if (values.length > 0 && nullCount > 0 && node.enum.filter((v: unknown) => v === null).length === nullCount) {
            return withDescription(z.enum(values as [string, ...string[]]).nullable(), node);
        }
    }
    if (Array.isArray(node.anyOf) || Array.isArray(node.oneOf)) {
        const variants = (node.anyOf ?? node.oneOf).map((v: unknown) => jsonSchemaToZod(v, strict, permissive));
        if (variants.length >= 2) {
            return withDescription(z.union(variants as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]), node);
        }
        if (variants.length === 1) return variants[0];
    }

    // `type: ["string", "null"]` — every listed type is a real alternative,
    // `null` included. Each one is converted with the node's other constraints
    // (minLength, properties, items, ...) so only the matching branch applies.
    if (Array.isArray(node.type)) {
        const rest = { ...node };
        delete rest.description;
        const types: unknown[] = Array.from(new Set(node.type));
        const nonNull = types.filter((t) => t !== 'null');
        const allowsNull = nonNull.length < types.length;
        if (nonNull.length === 0) return allowsNull ? withDescription(z.null(), node) : z.any();
        const variants = nonNull.map((t) => jsonSchemaToZod({ ...rest, type: t }, strict, permissive));
        // An unrecognised member degrades the whole node, as an unknown scalar `type` does.
        if (variants.some((v) => v._def?.typeName === 'ZodAny')) return z.any();
        const union = variants.length === 1
            ? variants[0]!
            : z.union(variants as [ZodTypeAny, ZodTypeAny, ...ZodTypeAny[]]);
        return withDescription(allowsNull ? union.nullable() : union, node);
    }

    switch (node.type) {
        case 'null':
            return withDescription(z.null(), node);
        case 'string': {
            let out = z.string();
            if (typeof node.minLength === 'number') out = out.min(node.minLength);
            if (typeof node.maxLength === 'number') out = out.max(node.maxLength);
            if (node.format === 'email') out = out.email();
            if (node.format === 'uri' || node.format === 'url') out = out.url();
            return withDescription(out, node);
        }
        case 'number':
        case 'integer': {
            let out = node.type === 'integer' ? z.number().int() : z.number();
            if (typeof node.minimum === 'number') out = out.min(node.minimum);
            if (typeof node.maximum === 'number') out = out.max(node.maximum);
            return withDescription(out, node);
        }
        case 'boolean':
            return withDescription(z.boolean(), node);
        case 'array':
            return withDescription(z.array(jsonSchemaToZod(node.items, strict, permissive)), node);
        case 'object': {
            const properties: Record<string, any> = node.properties ?? {};
            const required: string[] = Array.isArray(node.required) ? node.required : [];
            const shape: Record<string, ZodTypeAny> = {};
            for (const [key, value] of Object.entries(properties)) {
                const child = jsonSchemaToZod(value, strict, permissive);
                // `strict` promotes every declared property to required, which is
                // what providers with strict JSON mode expect.
                shape[key] = strict || required.includes(key) ? child : child.optional();
            }
            const object = z.object(shape);
            if (strict || node.additionalProperties === false) return withDescription(object.strict(), node);
            // `permissive` keeps keys the schema did not declare instead of
            // stripping them — for TOOL arguments, where the upstream API is
            // the judge and a property-less `body: { type: object }` would
            // otherwise arrive empty.
            return withDescription(permissive ? object.passthrough() : object, node);
        }
        default:
            return z.any();
    }
}

function withDescription<T extends ZodTypeAny>(schema: T, node: Record<string, any>): T {
    return typeof node.description === 'string' && node.description.length > 0
        ? (schema.describe(node.description) as T)
        : schema;
}

/**
 * The argument schema a bound tool shows the model.
 *
 * OpenAPI and MCP tools used to be bound with `z.object({}).passthrough()`,
 * which reaches the model as an object with NO properties: it saw a tool's
 * name and description and had to guess every argument. The real schema only
 * went to the trace. This hands the model the action's own input schema —
 * names, types, enums, descriptions, required fields — permissively, so an
 * argument the schema did not declare still reaches the upstream API.
 */
export function toolInputSchemaToZod(inputSchema: unknown): ZodTypeAny {
    const fallback = z.object({}).passthrough();
    if (!inputSchema || typeof inputSchema !== 'object') return fallback;
    // A schema that DECLARES an object with no properties is a tool that takes
    // no arguments (an OpenAPI operation with no parameters, an MCP tool with
    // an empty input) — a closed empty object, not "anything goes". The open
    // form has no strict-mode encoding at the top level, and providers in
    // strict mode rejected the whole request over it.
    const declared = inputSchema as { type?: unknown; properties?: unknown; additionalProperties?: unknown };
    if (declared.type === 'object'
        && (!declared.properties || Object.keys(declared.properties as object).length === 0)
        && declared.additionalProperties !== true
        && typeof declared.additionalProperties !== 'object') {
        return z.object({}).strict();
    }
    try {
        const converted = jsonSchemaToZod(inputSchema, false, true);
        // A tool call's arguments are always an object; a schema that did
        // not convert to one carries no usable contract.
        return converted instanceof z.ZodObject ? converted : fallback;
    } catch {
        return fallback;
    }
}

/** Returns the zod contract for the agent's final answer, or undefined. */
export function resolveStructuredOutputSchema(
    structuredOutput: IAgentStructuredOutput | undefined,
): ZodTypeAny | undefined {
    if (!structuredOutput?.enabled || !structuredOutput.schema) return undefined;
    const schema = jsonSchemaToZod(structuredOutput.schema, structuredOutput.strict === true);
    // A bare `z.any()` is not a contract — treat it as "not configured" so the
    // agent keeps its normal free-text behaviour instead of silently no-opping.
    return schema._def?.typeName === 'ZodAny' ? undefined : schema;
}

/** A request's schema is held to the same size ceiling as the stored one. */
export const MAX_RESPONSE_FORMAT_SCHEMA_BYTES = 64 * 1024;

/**
 * The zod contract for a per-request structured output (`text.format`,
 * `response_format`). `json_object` is any JSON object. A `json_schema` that does
 * not convert to an object schema (the converter degrades what it does not
 * understand to `z.any()`, which is no contract) is refused, so the caller hears
 * about it instead of getting free text back.
 */
export function resolveResponseFormatSchema(
    format: AgentResponseFormat,
): { ok: true; schema: ZodTypeAny } | { ok: false; message: string } {
    if (format.type === 'json_object') return { ok: true, schema: z.object({}).passthrough() };
    if (format.type !== 'json_schema' || !format.schema || typeof format.schema !== 'object') {
        return { ok: false, message: 'response_format json_schema needs a schema object' };
    }
    let size = 0;
    try { size = JSON.stringify(format.schema).length; } catch { return { ok: false, message: 'response_format schema must be JSON' }; }
    if (size > MAX_RESPONSE_FORMAT_SCHEMA_BYTES) {
        return { ok: false, message: `response_format schema must be at most ${MAX_RESPONSE_FORMAT_SCHEMA_BYTES} bytes` };
    }
    if ((format.schema as { type?: unknown }).type !== 'object') {
        return { ok: false, message: 'response_format schema\'s top level must be `type: "object"`' };
    }
    const schema = jsonSchemaToZod(format.schema, format.strict === true);
    if (schema._def?.typeName === 'ZodAny' || !(schema instanceof z.ZodObject)) {
        return { ok: false, message: 'response_format schema is not one the agent can enforce' };
    }
    if (Object.keys((schema as z.ZodObject<z.ZodRawShape>).shape).length === 0
        && (format.schema as { additionalProperties?: unknown }).additionalProperties !== true) {
        return { ok: false, message: 'response_format schema declares no properties' };
    }
    return { ok: true, schema };
}

/**
 * The contract for the turn's final answer: the request's own format when it
 * brought one (it replaces the agent's configured structured output for that
 * turn), otherwise the agent's. Requests are checked when they come in; a
 * stored format that still fails to convert fails the run rather than hand back
 * free text where the caller asked for a contract.
 */
export function resolveTurnOutputSchema(
    config: Pick<IAgentConfig, 'structuredOutput'>,
    responseFormat?: AgentResponseFormat | null,
): ZodTypeAny | undefined {
    if (responseFormat) {
        const resolved = resolveResponseFormatSchema(responseFormat);
        if (!resolved.ok) throw new Error(resolved.message);
        return resolved.schema;
    }
    return resolveStructuredOutputSchema(config.structuredOutput);
}

/**
 * Skill policy — only meaningful when the agent actually has skills, mirroring
 * how `subagentPolicy` is only emitted once there are sub-agents.
 */
export function resolveAgentSkillPolicy(config: IAgentConfig): SmartAgentOptions['skillPolicy'] {
    if (!config.skills || config.skills.length === 0) return undefined;
    const policy = config.skillPolicy;
    return compact({
        maxOpenSkills: positive(policy?.maxOpenSkills, 3),
        maxBoundToolsPerSkill: positive(policy?.maxBoundToolsPerSkill, 10),
        maxBoundToolsTotal: positive(policy?.maxBoundToolsTotal, 20),
        disclosure: policy?.disclosure,
    }) as SmartAgentOptions['skillPolicy'];
}
