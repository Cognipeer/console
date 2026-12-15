/**
 * The "lethal trifecta" of an agent: private data + untrusted content + a way to send data out.
 *
 * An agent that has all three at once can be talked into data theft by text hidden in the untrusted
 * content: the model reads the private data and sends it out. This file looks at the agent's tools
 * (the rows of Configure -> Approvals & questions, see `hitlToolRows`) and says which tools fall in
 * which class, so the builder and the save check can warn with the same answer.
 *
 * Pure and dependency-free (types only), like `actionAnnotations.ts`: the settings screen and the
 * server run the same function. What it cannot know from a tool's name alone (who an MCP server signs
 * in as, whether its tool is marked open-world) arrives as {@link TrifectaToolFacts}, built from the
 * source records by `agentLethalTrifectaFacts.ts`.
 *
 * Mapping (RULES below is the single place to change it; first matching rule of a class wins):
 *
 *   private data        knowledge_*, any `knowledge` row                        reads a knowledge base
 *                       memory_search / memory_write / memory_forget            reads agent memory
 *                       conversation_search                                     reads earlier conversations
 *                       read, sandbox_read_file, sandbox_list_files,
 *                       session_files_list|read|view_image                      reads files of the session / sandbox
 *                       connector action that reads                             reads connector data
 *                       tool / MCP tool that signs in as someone (any upstream
 *                         auth but none; OAuth, Console identity) and is not
 *                         marked write-only (kind reads or no hints)            reads data it signs in for
 *                       internal MCP server `knowledge-base`                    reads a Knowledge Base
 *                       internal MCP server `agent-observability`               reads agent sessions
 *   untrusted content   web_search (system `web_search`)                        searches the web
 *                       browser_* (system `browser_use`, internal `browser`)    reads web pages
 *                       web_fetch / URL or page fetch tools (system `crawler`)  fetches web pages
 *                       connector action that reads                             reads content written by others
 *                       client tool (results are untrusted input)               returns what the caller's page sends
 *                       tool on a `remote` / `stdio` MCP server, or a Tools
 *                         service MCP source, unless `openWorldHint: false`     third-party server output
 *   sends data out      browser_* tools                                         navigates to addresses
 *                       web_fetch / URL fetch tools                             requests addresses
 *                       sandbox_exec, sandbox_run_code (unless the template
 *                         is known to block the network)                        runs code that can reach the network
 *                       any bound / system tool of kind writes | destructive
 *                         that is not `openWorldHint: false`                    sends, posts or changes data elsewhere
 *                       same, kind nohints                                      not marked read-only: may send data out
 *
 * Not counted: client tools as an exit (the caller's own page), the question tool, memory and
 * session-file writes (they stay inside Console), sub-agents and skills (their tools are decided by the
 * SDK, not listed in the config). A tool the agent no longer has (`stale`) is ignored.
 */

export type TrifectaClass = 'privateData' | 'untrustedContent' | 'externalComms';

export interface TrifectaTool {
    name: string;
    origin: string;
    sourceKey?: string;
    /** One short phrase: why it is in the class, e.g. "reads a knowledge base". */
    reason: string;
}

export interface LethalTrifecta {
    privateData: TrifectaTool[];
    untrustedContent: TrifectaTool[];
    externalComms: TrifectaTool[];
    /** All three classes are non-empty. */
    complete: boolean;
    /** Exits whose effective approval policy is not `always`: they run without a person. */
    unguardedExits: TrifectaTool[];
    /** Tool approval is switched off for the agent (the option the check was given). */
    approvalOff: boolean;
    /** Every exit runs without a person (approval is off, or each exit is set to "Never ask"): nothing stands between the three. */
    allExitsUnguarded: boolean;
}

/** A tool as the approvals table builds it (`HitlToolRow` is assignable). */
export interface TrifectaToolInput {
    name: string;
    origin: string;
    sourceKey?: string;
    kind: 'reads' | 'writes' | 'destructive' | 'nohints';
    effective: 'always' | 'never';
    stale?: boolean;
}

/** What the source of a bound tool says about it, by tool name. */
export interface TrifectaToolFacts {
    /** MCP server source type (`openapi|remote|stdio|internal|composite`) or tool record type (`openapi|mcp|connector`). */
    sourceType?: string;
    /** Internal MCP server: the provider id (`knowledge-base`, `browser`, `sandbox`…). */
    internalProvider?: string;
    /** The source signs in as someone: any upstream auth but none. */
    authenticated?: boolean;
    /** The tool is an action of a connector. */
    connector?: boolean;
    /** The tool's own `openWorldHint` marking, when it has one. */
    openWorldHint?: boolean;
}

export interface TrifectaOptions {
    facts?: Readonly<Record<string, TrifectaToolFacts | undefined>>;
    /** Tool approval is switched off for the agent: nothing waits for a person. */
    approvalOff?: boolean;
    /** The sandbox template is known to block the network. */
    sandboxNetworkBlocked?: boolean;
}

interface RuleContext {
    tool: TrifectaToolInput;
    facts: TrifectaToolFacts;
    options: TrifectaOptions;
}

interface TrifectaRule {
    id: string;
    class: TrifectaClass;
    reason: string;
    matches: (context: RuleContext) => boolean;
}

const KNOWLEDGE_PREFIX = 'knowledge_';
const MEMORY_NAMES = ['memory_search', 'memory_write', 'memory_forget'];
/** `read` is the sandbox's file reader; it is only that name on a sandbox (or runtime) row. */
const FILE_READ_NAMES = ['read', 'sandbox_read_file', 'sandbox_list_files', 'session_files_list', 'session_files_read', 'session_files_view_image'];
const SANDBOX_RUN_NAMES = ['sandbox_exec', 'sandbox_run_code'];
const FETCH_NAME = /(^|_)(web_fetch|fetch|scrape|crawl|read_url|open_url|get_url)(_|$)/;
const THIRD_PARTY_MCP = ['remote', 'stdio'];

const isBrowser = ({ tool, facts }: RuleContext) =>
    tool.name.startsWith('browser_') || tool.sourceKey === 'browser_use' || facts.internalProvider === 'browser';
const isFetch = ({ tool }: RuleContext) =>
    tool.origin !== 'client' && (FETCH_NAME.test(tool.name) || (tool.origin === 'system' && tool.sourceKey === 'crawler'));
/** A tool Console or the Tools / MCP services give the agent, as opposed to the caller's own page or a leftover entry. */
const isBound = ({ tool }: RuleContext) => tool.origin === 'tool' || tool.origin === 'mcp' || tool.origin === 'system';
const notWriteOnly = ({ tool }: RuleContext) => tool.kind === 'reads' || tool.kind === 'nohints';

export const TRIFECTA_RULES: readonly TrifectaRule[] = [
    // ── private data ──
    { id: 'knowledge', class: 'privateData', reason: 'reads a knowledge base', matches: ({ tool }) => tool.origin === 'knowledge' || tool.name.startsWith(KNOWLEDGE_PREFIX) },
    { id: 'conversation-history', class: 'privateData', reason: 'reads earlier conversations', matches: ({ tool }) => tool.name === 'conversation_search' },
    { id: 'memory', class: 'privateData', reason: 'reads agent memory', matches: ({ tool }) => tool.origin === 'memory' || MEMORY_NAMES.includes(tool.name) },
    { id: 'file-reads', class: 'privateData', reason: 'reads files of the session or sandbox', matches: ({ tool }) => tool.origin !== 'client' && (tool.name === 'read' ? tool.origin === 'sandbox' || tool.origin === 'runtime' : FILE_READ_NAMES.includes(tool.name)) },
    { id: 'connector-read', class: 'privateData', reason: 'reads connector data', matches: ({ tool, facts }) => facts.connector === true && tool.kind === 'reads' },
    { id: 'internal-knowledge-base', class: 'privateData', reason: 'reads a Knowledge Base', matches: ({ facts }) => facts.internalProvider === 'knowledge-base' },
    { id: 'internal-observability', class: 'privateData', reason: 'reads agent sessions', matches: ({ facts }) => facts.internalProvider === 'agent-observability' },
    { id: 'signed-in-source', class: 'privateData', reason: 'reads data it signs in for', matches: (context) => context.facts.authenticated === true && isBound(context) && notWriteOnly(context) },

    // ── untrusted content ──
    { id: 'web-search', class: 'untrustedContent', reason: 'searches the web', matches: ({ tool }) => tool.name === 'web_search' || (tool.origin === 'system' && tool.sourceKey === 'web_search') },
    { id: 'browser', class: 'untrustedContent', reason: 'reads web pages in a browser', matches: isBrowser },
    { id: 'fetch', class: 'untrustedContent', reason: 'fetches web pages', matches: isFetch },
    { id: 'connector-content', class: 'untrustedContent', reason: 'reads content written by others', matches: ({ tool, facts }) => facts.connector === true && tool.kind === 'reads' },
    { id: 'client-tool', class: 'untrustedContent', reason: 'returns what the caller\'s page sends', matches: ({ tool }) => tool.origin === 'client' },
    {
        id: 'third-party-server',
        class: 'untrustedContent',
        reason: 'comes from a third-party server',
        matches: ({ tool, facts }) => (tool.origin === 'mcp' || tool.origin === 'tool')
            && THIRD_PARTY_MCP.concat(tool.origin === 'tool' ? ['mcp'] : []).includes(facts.sourceType ?? '')
            && facts.openWorldHint !== false,
    },

    // ── sends data out ──
    { id: 'browser-navigates', class: 'externalComms', reason: 'navigates to addresses', matches: isBrowser },
    { id: 'fetch-requests', class: 'externalComms', reason: 'requests addresses', matches: isFetch },
    {
        id: 'sandbox-network',
        class: 'externalComms',
        reason: 'runs code that can reach the network',
        matches: ({ tool, options }) => SANDBOX_RUN_NAMES.includes(tool.name) && tool.origin !== 'client' && options.sandboxNetworkBlocked !== true,
    },
    {
        id: 'writes',
        class: 'externalComms',
        reason: 'sends, posts or changes data elsewhere',
        matches: (context) => isBound(context) && (context.tool.kind === 'writes' || context.tool.kind === 'destructive') && context.facts.openWorldHint !== false,
    },
    {
        id: 'nohints',
        class: 'externalComms',
        reason: 'is not marked read-only, so it may send data out',
        matches: (context) => isBound(context) && context.tool.kind === 'nohints' && context.facts.openWorldHint !== false,
    },
];

const NO_FACTS: TrifectaToolFacts = {};

/** Which classes the agent's tools fall in, and whether together they make the trifecta. */
export function classifyLethalTrifecta(tools: readonly TrifectaToolInput[], options: TrifectaOptions = {}): LethalTrifecta {
    const result: LethalTrifecta = {
        privateData: [],
        untrustedContent: [],
        externalComms: [],
        complete: false,
        unguardedExits: [],
        approvalOff: options.approvalOff === true,
        allExitsUnguarded: false,
    };
    for (const tool of tools) {
        if (tool.stale || tool.origin === 'unknown') continue;
        const context: RuleContext = { tool, facts: options.facts?.[tool.name] ?? NO_FACTS, options };
        for (const trifectaClass of ['privateData', 'untrustedContent', 'externalComms'] as const) {
            const rule = TRIFECTA_RULES.find((candidate) => candidate.class === trifectaClass && candidate.matches(context));
            if (!rule) continue;
            const entry: TrifectaTool = {
                name: tool.name,
                origin: tool.origin,
                ...(tool.sourceKey ? { sourceKey: tool.sourceKey } : {}),
                reason: rule.reason,
            };
            result[trifectaClass].push(entry);
            if (trifectaClass === 'externalComms' && (options.approvalOff === true || tool.effective !== 'always')) {
                result.unguardedExits.push(entry);
            }
        }
    }
    result.complete = result.privateData.length > 0 && result.untrustedContent.length > 0 && result.externalComms.length > 0;
    const unguarded = new Set(result.unguardedExits.map((exit) => exit.name));
    result.allExitsUnguarded = result.externalComms.length > 0 && result.externalComms.every((exit) => unguarded.has(exit.name));
    return result;
}

/** The classes one tool falls in (for the badges in the table). */
export function trifectaClassesOf(result: LethalTrifecta, name: string): TrifectaClass[] {
    const classes: TrifectaClass[] = [];
    if (result.privateData.some((tool) => tool.name === name)) classes.push('privateData');
    if (result.untrustedContent.some((tool) => tool.name === name)) classes.push('untrustedContent');
    if (result.externalComms.some((tool) => tool.name === name)) classes.push('externalComms');
    return classes;
}
