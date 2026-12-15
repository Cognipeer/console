/**
 * Citations: which of the sources a turn's tools handed to the model the answer actually used.
 *
 * Agents with `config.citations` on run each turn inside a source registry (AsyncLocalStorage, like the knowledge
 * exposure). A tool that hands the model something it can cite registers it and labels it in its result
 * (`[source 3]`): the knowledge search per matched document, the web search per page, any tool per MCP
 * `resource_link`. Numbers are unique within the conversation (a registry starts after the highest number its
 * conversation issued), and the same document or page keeps its number within a turn.
 *
 * The model cites with `[3]` (or `[3, 5]`) after the statement. At the end of the turn the markers are taken out of
 * the answer, numbers the registry never issued are dropped (a model can make one up), and the message keeps the cited
 * sources in the order they are first cited plus where each was cited (character offsets into the clean text). While
 * the answer streams, `createCitationStreamFilter` hides the markers the same way.
 *
 * Every source carries its `origin`: `tool` for what a tool registered. A model provider's own citations (document
 * blocks, `file_search` / `web_search` annotations) can register as `provider` sources and add marks with offsets
 * later without changing what the API or the portal read.
 *
 * The `retrieved` mode (`config.citations: { mode: 'retrieved' }`, see `citationSettings.ts`) uses the same registry
 * differently: a tool also hands it what the retrieval said (the capability, the knowledge base score of the passage,
 * the web search position, the start of the passage, the query), and the answer lists what the tools returned instead
 * of what the model cited (`retrieved()`, the message's `retrievedSources`). Unless the agent also asks the answer to
 * mark its sources (`markCited`), the model is shown no numbers: the results carry no labels and the prompt says
 * nothing about citing.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type {
    AgentRetrievedSourceFrom,
    IAgentCitationKnowledgeRef,
    IAgentCitationMark,
    IAgentCitationSource,
    IAgentRetrievedSource,
} from '@/lib/database/provider/types.domain';
import { citationLabelsOn, citationSettingsOf, RETRIEVED_SOURCE_FROM, type CitationSettings } from './citationSettings';

export type KnowledgeSourceRef = IAgentCitationKnowledgeRef;
export type CitationSource = IAgentCitationSource;
export type RetrievedSource = IAgentRetrievedSource;

/**
 * What a retrieval said about a source, kept for the `retrieved` mode: which capability returned it, the knowledge
 * base's score of the matched passage or the web search position, the start of the passage, the query.
 */
export interface RetrievalDetail {
    from: AgentRetrievedSourceFrom;
    score?: number;
    rank?: number;
    snippet?: string;
    query?: string;
}

export type CitationSourceInput = Omit<CitationSource, 'n' | 'origin'> & {
    origin?: CitationSource['origin'];
    retrieval?: RetrievalDetail;
};

export type CitationMark = IAgentCitationMark;

/** What a turn's message stores about its sources. */
export interface MessageCitations {
    /** The cited sources, in the order the answer first cites them. */
    citations: CitationSource[];
    citationMarks: CitationMark[];
    /** The highest number the conversation has issued after this turn (the next turn starts above it). */
    citationSeq: number;
    /** `retrieved` mode: the sources the turn's tools returned, as the answer lists them. */
    retrievedSources?: RetrievedSource[];
}

const MAX_TITLE = 300;
const MAX_SNIPPET = 280;
const MAX_QUERY = 300;

/** A passage or snippet as a retrieved source shows it: one line, cut at a word. */
export function snippetOf(text: unknown, max = MAX_SNIPPET): string | undefined {
    if (typeof text !== 'string') return undefined;
    const flat = text.replace(/\s+/g, ' ').trim();
    if (!flat) return undefined;
    if (flat.length <= max) return flat;
    const cut = flat.slice(0, max);
    const space = cut.lastIndexOf(' ');
    return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function mergeDetail(known: RetrievalDetail | undefined, next: RetrievalDetail): RetrievalDetail {
    if (!known) return next;
    // The best passage speaks for the document: its score, its snippet, its query.
    const better = next.score !== undefined && (known.score === undefined || next.score > known.score);
    const score = better ? next.score : known.score;
    const rank = next.rank !== undefined && (known.rank === undefined || next.rank < known.rank) ? next.rank : known.rank;
    const snippet = better ? next.snippet ?? known.snippet : known.snippet ?? next.snippet;
    const query = better ? next.query ?? known.query : known.query ?? next.query;
    return {
        from: known.from,
        ...(score !== undefined ? { score } : {}),
        ...(rank !== undefined ? { rank } : {}),
        ...(snippet ? { snippet } : {}),
        ...(query ? { query } : {}),
    };
}

const finiteNumber = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined;

function identityOf(source: CitationSourceInput): string | null {
    if (source.knowledge) return `kb:${source.knowledge.projectId ?? ''}:${source.knowledge.moduleKey}:${source.knowledge.documentId}`;
    if (source.url) return `url:${source.url}`;
    return null;
}

/** An http(s) address, or undefined. */
export function citationUrlOf(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!/^https?:\/\/\S+$/i.test(trimmed)) return undefined;
    try {
        return new URL(trimmed).toString();
    } catch {
        return undefined;
    }
}

/** The sources one turn can cite (or, in `retrieved` mode, lists). */
export class CitationRegistry {
    private readonly byNumber = new Map<number, CitationSource>();
    private readonly byIdentity = new Map<string, number>();
    private readonly details = new Map<number, RetrievalDetail>();
    private seq: number;
    /** What the agent's `config.citations` asks for (default: the cited mode). */
    readonly settings: CitationSettings;

    /** `startAfter`: the highest number the conversation issued so far. */
    constructor(startAfter = 0, settings: CitationSettings = citationSettingsOf(true)) {
        this.seq = Number.isInteger(startAfter) && startAfter > 0 ? startAfter : 0;
        this.settings = settings;
    }

    /**
     * The tool results carry `[source n]` labels and the model is told to cite them: the cited mode, or the retrieved
     * mode with `markCited`. Without labels the sources are still collected, the model just never sees a number.
     */
    get labels(): boolean {
        return citationLabelsOn(this.settings);
    }

    /** Registers a source (the same document or page again keeps its number) and returns its number. */
    register(input: CitationSourceInput): number {
        const identity = identityOf(input);
        const known = identity ? this.byIdentity.get(identity) : undefined;
        if (known !== undefined) {
            if (input.retrieval) this.details.set(known, mergeDetail(this.details.get(known), cleanDetail(input.retrieval)));
            return known;
        }
        const n = ++this.seq;
        if (input.retrieval) this.details.set(n, cleanDetail(input.retrieval));
        const url = citationUrlOf(input.url);
        const title = (input.title || url || input.knowledge?.fileName || `Source ${n}`).trim().slice(0, MAX_TITLE);
        const source: CitationSource = {
            n,
            kind: input.kind,
            title,
            ...(url ? { url } : {}),
            ...(input.knowledge ? { knowledge: { ...input.knowledge } } : {}),
            ...(input.tool ? { tool: input.tool } : {}),
            origin: input.origin ?? 'tool',
        };
        this.byNumber.set(n, source);
        if (identity) this.byIdentity.set(identity, n);
        return n;
    }

    get(n: number): CitationSource | undefined {
        return this.byNumber.get(n);
    }

    /** The highest number issued. */
    get lastNumber(): number {
        return this.seq;
    }

    get size(): number {
        return this.byNumber.size;
    }

    /**
     * The sources the turn's tools returned, as the `retrieved` mode lists them: the capabilities it includes, in the
     * order knowledge, web search, web pages, MCP resources; knowledge base documents by score (best first), web
     * results by position, the rest as they came; at most `maxPerSource` of each. `cited`: the numbers the answer
     * cited, when it cites.
     */
    retrieved(cited?: ReadonlySet<number>): RetrievedSource[] {
        const { include, maxPerSource } = this.settings;
        const out: RetrievedSource[] = [];
        for (const from of RETRIEVED_SOURCE_FROM) {
            if (!include.includes(from)) continue;
            const group = [...this.details.entries()]
                .filter(([, detail]) => detail.from === from)
                .map(([n, detail], order) => ({ n, detail, order }));
            group.sort((a, b) => {
                if (from === 'knowledge') {
                    const sa = a.detail.score ?? Number.NEGATIVE_INFINITY;
                    const sb = b.detail.score ?? Number.NEGATIVE_INFINITY;
                    if (sa !== sb) return sb - sa;
                } else if (from === 'web_search') {
                    const ra = a.detail.rank ?? Number.POSITIVE_INFINITY;
                    const rb = b.detail.rank ?? Number.POSITIVE_INFINITY;
                    if (ra !== rb) return ra - rb;
                }
                return a.order - b.order;
            });
            // (a source the answer cited stays past the cap: its marker needs a row to point at)
            const kept = group.filter((item, index) => index < maxPerSource || cited?.has(item.n));
            for (const { n, detail } of kept) {
                const source = this.byNumber.get(n);
                if (!source) continue;
                out.push({
                    ...source,
                    from: detail.from,
                    ...(detail.score !== undefined ? { score: detail.score } : {}),
                    ...(detail.rank !== undefined ? { rank: detail.rank } : {}),
                    ...(detail.snippet ? { snippet: detail.snippet } : {}),
                    ...(detail.query ? { query: detail.query } : {}),
                    ...(cited ? { cited: cited.has(n) } : {}),
                });
            }
        }
        return out;
    }
}

function cleanDetail(detail: RetrievalDetail): RetrievalDetail {
    const score = finiteNumber(detail.score);
    const rank = finiteNumber(detail.rank);
    const snippet = snippetOf(detail.snippet);
    const query = typeof detail.query === 'string' ? detail.query.trim().slice(0, MAX_QUERY) : '';
    return {
        from: detail.from,
        ...(score !== undefined ? { score: Math.round(score * 10_000) / 10_000 } : {}),
        ...(rank !== undefined && rank >= 1 ? { rank: Math.floor(rank) } : {}),
        ...(snippet ? { snippet } : {}),
        ...(query ? { query } : {}),
    };
}

const storage = new AsyncLocalStorage<CitationRegistry | null>();

/** Runs `fn` with `registry` as the turn's sources; `null` runs it with citations off (also inside a cited turn). */
export function runWithCitations<T>(registry: CitationRegistry | null, fn: () => T): T {
    return storage.run(registry, fn);
}

/** The registry of the turn running now, if it cites. */
export function currentCitations(): CitationRegistry | undefined {
    return storage.getStore() ?? undefined;
}

/**
 * For a tool: registers a source in the running turn and returns the label to put before it in the result
 * (`[source 3] `); an empty string when the turn does not cite (no registry, or a `retrieved` turn whose answer does
 * not mark its sources: the source is collected, the model is not shown a number).
 */
export function citeSource(input: CitationSourceInput): string {
    const registry = currentCitations();
    if (!registry) return '';
    const n = registry.register(input);
    return registry.labels ? `[source ${n}] ` : '';
}

/** The highest number a conversation's earlier messages issued. */
export function citationSeqOf(messages: ReadonlyArray<{ citationSeq?: unknown }> | undefined): number {
    let seq = 0;
    for (const message of messages ?? []) {
        const value = message?.citationSeq;
        if (typeof value === 'number' && Number.isInteger(value) && value > seq) seq = value;
    }
    return seq;
}

/** What the system prompt says to an agent that cites. */
export const CITATION_INSTRUCTION = [
    'Citing sources: some tool results are labelled "[source N]".',
    'When a statement in your answer relies on such a result, put its number in square brackets right after the statement, e.g. "Leave is 14 days [3]." or "[3, 5]" for several.',
    'Cite only numbers you were given; never invent one, and do not list the sources at the end: they are shown to the reader.',
].join(' ');

// ---------------------------------------------------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------------------------------------------------

/**
 * A marker group: `[3]`, `[3, 5]`, `[3][5]` counts as two. At most three digits a number (a year in brackets is not a
 * citation), not a markdown link (`[3](…)`) or a link reference (`[3]:`), not right after another `]` of a link text.
 * The spaces before it go with it, so "days [3]." becomes "days.".
 */
const MARKER = /[ \t]*\[(\d{1,3}(?:[ \t]*,[ \t]*\d{1,3})*)\](?![(:])/g;

interface Span {
    start: number;
    end: number;
}

/** The parts of `text` that are code (fenced blocks and inline spans); an unclosed one runs to the end. */
function codeSpans(text: string): Span[] {
    const spans: Span[] = [];
    let i = 0;
    while (i < text.length) {
        if (text.startsWith('```', i)) {
            const close = text.indexOf('```', i + 3);
            const end = close < 0 ? text.length : close + 3;
            spans.push({ start: i, end });
            i = end;
        } else if (text[i] === '`') {
            const close = text.indexOf('`', i + 1);
            const end = close < 0 ? text.length : close + 1;
            spans.push({ start: i, end });
            i = end;
        } else {
            i += 1;
        }
    }
    return spans;
}

const inside = (spans: Span[], at: number) => spans.some((s) => at >= s.start && at < s.end);

/** The answer without its markers, and where each marker stood (offsets into the clean text) with its numbers. */
export function stripCitationMarkers(text: string): { text: string; found: Array<{ offset: number; numbers: number[] }> } {
    if (!text || !text.includes('[')) return { text, found: [] };
    const code = codeSpans(text);
    let out = '';
    let last = 0;
    const found: Array<{ offset: number; numbers: number[] }> = [];
    for (const match of text.matchAll(MARKER)) {
        const start = match.index ?? 0;
        const bracket = text.indexOf('[', start);
        if (inside(code, bracket)) continue;
        out += text.slice(last, start);
        last = start + match[0].length;
        const numbers = match[1]!.split(',').map((part) => Number(part.trim()));
        found.push({ offset: out.length, numbers });
    }
    out += text.slice(last);
    return { text: out, found };
}

/**
 * The answer as the message stores it: markers out, and the cited sources with where they were cited. A number the
 * registry never issued is dropped. A source cited twice is listed once, at its first citation.
 */
export function finalizeCitations(raw: string, registry: CitationRegistry | undefined): { text: string } & MessageCitations {
    const seq = registry?.lastNumber ?? 0;
    const retrievedMode = registry?.settings.mode === 'retrieved';
    if (registry && !registry.labels) {
        // A `retrieved` answer that does not mark its sources: the model was shown no numbers, so a `[3]` in it is the
        // model's own text and stays.
        return { text: raw, citations: [], citationMarks: [], citationSeq: seq, ...(retrievedMode ? { retrievedSources: registry.retrieved() } : {}) };
    }
    const { text, found } = stripCitationMarkers(raw);
    if (!registry) return { text, citations: [], citationMarks: [], citationSeq: seq };
    const citations: CitationSource[] = [];
    const listed = new Set<number>();
    const marks: CitationMark[] = [];
    for (const { offset, numbers } of found) {
        for (const n of numbers) {
            const source = registry.get(n);
            if (!source) continue;
            if (!listed.has(n)) {
                listed.add(n);
                citations.push(source);
            }
            if (!marks.some((m) => m.offset === offset && m.n === n)) marks.push({ offset, n });
        }
    }
    return {
        text,
        citations,
        citationMarks: marks,
        citationSeq: seq,
        ...(retrievedMode ? { retrievedSources: registry.retrieved(listed) } : {}),
    };
}

/** The tail that may still become a marker: spaces, then an opening bracket with digits and commas so far. */
const PENDING_TAIL = /[ \t]*(?:\[[\d, \t]{0,16})?$/;

/**
 * Hides markers in a streamed answer. Text is held back only while it could still turn out to be a marker (trailing
 * spaces, `[1`, `[1, `); `flush` hands on what is left at the end.
 */
export function createCitationStreamFilter(emit: (text: string) => void): { push: (chunk: string) => void; flush: () => void } {
    let raw = '';
    let emitted = 0;
    const send = (upTo: number) => {
        const clean = stripCitationMarkers(raw.slice(0, upTo)).text;
        if (clean.length > emitted) {
            emit(clean.slice(emitted));
            emitted = clean.length;
        }
    };
    return {
        push(chunk: string) {
            if (!chunk) return;
            raw += chunk;
            const tail = PENDING_TAIL.exec(raw);
            send(tail ? raw.length - tail[0].length : raw.length);
        },
        flush() {
            send(raw.length);
        },
    };
}

// ---------------------------------------------------------------------------------------------------------------------
// The Responses wire (OpenAI-compatible annotations)
// ---------------------------------------------------------------------------------------------------------------------

export type CitationAnnotation =
    | { type: 'url_citation'; url: string; title: string; start_index: number; end_index: number }
    | { type: 'file_citation'; file_id: string; filename: string; index: number };

/**
 * A message's citations as `output_text` annotations, one per mark (a marker sits after the statement, so both ends of
 * a `url_citation` are its offset). A file without a document id (an MCP resource without an address) has nothing a
 * client could open, and is left out.
 */
export function citationAnnotationsOf(message: Partial<MessageCitations> | undefined): CitationAnnotation[] {
    const byNumber = new Map((message?.citations ?? []).map((source) => [source.n, source]));
    const out: CitationAnnotation[] = [];
    for (const mark of message?.citationMarks ?? []) {
        const source = byNumber.get(mark.n);
        if (!source) continue;
        if (source.url && (source.kind === 'url' || !source.knowledge)) {
            out.push({ type: 'url_citation', url: source.url, title: source.title, start_index: mark.offset, end_index: mark.offset });
        } else if (source.knowledge) {
            out.push({ type: 'file_citation', file_id: source.knowledge.documentId, filename: source.title, index: mark.offset });
        }
    }
    return out;
}

/**
 * A retrieved source as the Responses API returns it (`retrieved_sources`). Not an annotation: an annotation points
 * at a place in the answer, a retrieved source has none.
 */
export interface RetrievedSourceWire {
    /** `src_<n>`: the source's number in the conversation (the `[n]` it is cited with, when the answer cites). */
    id: string;
    type: 'file' | 'url';
    /** The capability that returned it. */
    origin: RetrievedSource['from'];
    title: string;
    url?: string;
    /** A knowledge base document: its id, file name and the knowledge base's key. */
    file_id?: string;
    filename?: string;
    knowledge_base?: string;
    score?: number;
    rank?: number;
    snippet?: string;
    query?: string;
    tool?: string;
    cited?: boolean;
}

/** A message's retrieved sources for the Responses API; empty when the agent does not list them. */
export function retrievedSourcesWireOf(message: Partial<MessageCitations> | undefined): RetrievedSourceWire[] {
    return (message?.retrievedSources ?? []).map((source) => ({
        id: `src_${source.n}`,
        type: source.kind,
        origin: source.from,
        title: source.title,
        ...(source.url ? { url: source.url } : {}),
        ...(source.knowledge
            ? {
                file_id: source.knowledge.documentId,
                ...(source.knowledge.fileName ? { filename: source.knowledge.fileName } : {}),
                knowledge_base: source.knowledge.moduleKey,
            }
            : {}),
        ...(source.score !== undefined ? { score: source.score } : {}),
        ...(source.rank !== undefined ? { rank: source.rank } : {}),
        ...(source.snippet ? { snippet: source.snippet } : {}),
        ...(source.query ? { query: source.query } : {}),
        ...(source.tool ? { tool: source.tool } : {}),
        ...(source.cited !== undefined ? { cited: source.cited } : {}),
    }));
}
