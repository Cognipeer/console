/**
 * What a tool action says about its effects, and the one rule that reads it.
 *
 * The markings are the MCP `ToolAnnotations` shape. Where they come from depends on the source: an MCP
 * server sends them in `tools/list`, an OpenAPI action gets `readOnlyHint` from its HTTP method, and a
 * managed tool carries what its owner set. Agent approval asks about every call that is not marked
 * read-only (`agentHumanInTheLoop.ts`), so a missing marking means "asks", never "does not ask".
 *
 * Pure and dependency-free (types only): the agent settings screen classifies a tool with the same code
 * the runtime runs.
 */

import type { IToolAction, IToolActionAnnotations } from '@/lib/database/provider/types.domain';

/** HTTP methods that only read. Everything else may change something. */
const READ_ONLY_HTTP_METHODS: readonly string[] = ['GET', 'HEAD'];

/** The kind of a tool as far as approval is concerned. */
export type ToolKind = 'reads' | 'writes' | 'destructive' | 'nohints';

export const TOOL_KINDS: readonly ToolKind[] = ['reads', 'writes', 'destructive', 'nohints'];

export function httpMethodReadsOnly(method: string | undefined): boolean {
    return READ_ONLY_HTTP_METHODS.includes((method ?? '').trim().toUpperCase());
}

/** Only the known markings, with the right types: whatever a server sent beyond them is dropped. */
export function sanitizeAnnotations(raw: unknown): IToolActionAnnotations | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const source = raw as Record<string, unknown>;
    const out: IToolActionAnnotations = {};
    if (typeof source.title === 'string' && source.title.trim()) out.title = source.title.trim().slice(0, 200);
    for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        if (typeof source[key] === 'boolean') out[key] = source[key];
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Does Cognipeer trust the hints of this MCP server? A `remote` or `stdio` server's hints come from code
 * outside Cognipeer: they are trusted when `metadata.trustServerHints` is true, and also when it is absent (the
 * server was created before the setting existed). Every other source (`openapi`, `internal`, `composite`) is
 * trusted: its markings are Cognipeer's own or derived from the HTTP method. A composite's member tools follow
 * their member server (the composite snapshot is built from the member's effective tools).
 */
export function serverHintsTrusted(server: { sourceType?: string; metadata?: unknown }): boolean {
    if (server.sourceType !== 'remote' && server.sourceType !== 'stdio') return true;
    const raw = server.metadata && typeof server.metadata === 'object'
        ? (server.metadata as Record<string, unknown>).trustServerHints
        : undefined;
    return raw !== false;
}

/**
 * Does Cognipeer trust the hints of the MCP server a custom tool of type `mcp` points at? Same semantics as
 * `serverHintsTrusted`: `metadata.trustServerHints === false` is not trusted, absent (a tool made before the setting
 * existed) is trusted. Every other tool type (OpenAPI, connector) is trusted.
 */
export function toolHintsTrusted(tool: { type?: string; metadata?: unknown }): boolean {
    return tool.type === 'mcp' ? serverHintsTrusted({ sourceType: 'remote', metadata: tool.metadata }) : true;
}

/**
 * The claims that lower caution, with the value of each that does: a tool marked read-only is not asked about,
 * and a tool marked closed-world is left out of the lethal-trifecta analysis. (`idempotentHint` and `title` carry no
 * rule, so they are neither.) The one place the list lives: `withoutCautionLoweringClaims` strips these claims from
 * what an untrusted server sent, and `lowersCaution` decides who may set them.
 */
const CAUTION_LOWERING_CLAIMS = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;

const CAUTION_LOWERING_FLAGS = Object.keys(CAUTION_LOWERING_CLAIMS) as ReadonlyArray<keyof typeof CAUTION_LOWERING_CLAIMS>;

/**
 * What a server that is not trusted says about a tool, without the claims that lower caution:
 * `readOnlyHint: true`, `destructiveHint: false` and `openWorldHint: false` are dropped; the claims that raise
 * caution stay. The one place the rule lives.
 */
export function withoutCautionLoweringClaims<T extends { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean }>(
    annotations: T | undefined,
): T | undefined {
    if (!annotations) return annotations;
    const out = { ...annotations };
    for (const flag of CAUTION_LOWERING_FLAGS) {
        if (out[flag] === CAUTION_LOWERING_CLAIMS[flag]) delete out[flag];
    }
    return out;
}

/**
 * Do the markings `after` ask for less caution than `before`? Both are markings as approval reads them
 * (`mcpToolMarkings`, the override already laid over what the server sent). They differ in caution when `after`
 * carries a caution-lowering claim (`CAUTION_LOWERING_CLAIMS`) that `before` did not: a tool that was asked about
 * becomes read-only, or a tool that was open-world or destructive becomes closed-world or non-destructive. A claim
 * `before` already carried (the server's own, when it is trusted, or one set earlier) is not a change, and a change
 * the other way (more caution) never lowers it.
 */
export function lowersCaution(before: IToolActionAnnotations | undefined, after: IToolActionAnnotations | undefined): boolean {
    return CAUTION_LOWERING_FLAGS.some((flag) => after?.[flag] === CAUTION_LOWERING_CLAIMS[flag] && before?.[flag] !== CAUTION_LOWERING_CLAIMS[flag]);
}

/**
 * The markings of a tool on an MCP server as approval reads them: the operator's override (kept in the
 * server's metadata) over what the server sent, over the source's default (Console's internal servers only
 * read), and, when none of them says, the HTTP method of an operation proxied from an OpenAPI spec.
 * When the server's hints are not trusted (`serverHintsTrusted`), what the server sent is read without the
 * claims that lower caution; the operator's override is always kept as set.
 */
export function mcpToolMarkings(
    tool: { annotations?: unknown; httpMethod?: string },
    override: unknown,
    sourceDefaults: unknown,
    options: { trustServerHints: boolean },
): IToolActionAnnotations {
    const sent = sanitizeAnnotations(tool.annotations);
    const marked: IToolActionAnnotations = {
        ...(sanitizeAnnotations(sourceDefaults) ?? {}),
        ...((options.trustServerHints ? sent : withoutCautionLoweringClaims(sent)) ?? {}),
        ...(sanitizeAnnotations(override) ?? {}),
    };
    if (marked.readOnlyHint === undefined && tool.httpMethod) marked.readOnlyHint = httpMethodReadsOnly(tool.httpMethod);
    return marked;
}

/**
 * The markings of an action (MCP-called ones read without the claims that lower caution when the hints are not
 * trusted), with the method-derived `readOnlyHint` filled in for an HTTP action that has
 * none (records saved before the field existed read the same as new ones, no migration). A marking the
 * action carries is never overridden.
 */
export function effectiveActionAnnotations(
    action: Pick<IToolAction, 'executionType' | 'httpMethod' | 'annotations'>,
    options: { trustServerHints: boolean },
): IToolActionAnnotations {
    const sent = sanitizeAnnotations(action.annotations);
    // What an MCP server sent counts only when its hints are trusted (`toolHintsTrusted`).
    const own = (action.executionType === 'mcp_call' && !options.trustServerHints ? withoutCautionLoweringClaims(sent) : sent) ?? {};
    if (own.readOnlyHint === undefined && action.executionType === 'openapi_http') {
        return { ...own, readOnlyHint: httpMethodReadsOnly(action.httpMethod) };
    }
    return own;
}

/** The markings an OpenAPI action is stored with at import. */
export function openApiActionAnnotations(method: string): IToolActionAnnotations {
    return { readOnlyHint: httpMethodReadsOnly(method) };
}

/**
 * Classifies a tool from its markings.
 *  - `readOnlyHint: true` -> reads;
 *  - not read-only and `destructiveHint: true` -> destructive;
 *  - `readOnlyHint: false` -> writes;
 *  - no `readOnlyHint` -> nohints (treated like writes: it asks).
 */
export function classifyAnnotations(annotations: IToolActionAnnotations | undefined): ToolKind {
    if (annotations?.readOnlyHint === true) return 'reads';
    if (annotations?.destructiveHint === true) return 'destructive';
    if (annotations?.readOnlyHint === false) return 'writes';
    return 'nohints';
}

export function isToolKind(value: unknown): value is ToolKind {
    return typeof value === 'string' && (TOOL_KINDS as readonly string[]).includes(value);
}
