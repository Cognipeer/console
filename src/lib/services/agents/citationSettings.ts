/**
 * `config.citations` read one way everywhere: the agent editor, validation and the run (see `citations.ts`).
 *
 * Stored as `true` / `false` (on = the sources the answer cites, the shape agents had first) or as an object that says
 * which mode, and for `retrieved` which sources and how many. Pure, so the browser can use it too.
 */

import type { AgentRetrievedSourceFrom, IAgentCitationSettings } from '@/lib/database/provider/types.domain';

export type CitationMode = 'off' | 'cited' | 'retrieved';

/** The capabilities a retrieved source can come from, in the order an answer lists them. */
export const RETRIEVED_SOURCE_FROM: readonly AgentRetrievedSourceFrom[] = ['knowledge', 'web_search', 'web_fetch', 'mcp'];

export const DEFAULT_MAX_PER_SOURCE = 5;
export const MAX_PER_SOURCE_LIMIT = 20;

export interface CitationSettings {
    mode: CitationMode;
    /** Retrieved: the capabilities whose sources are listed. */
    include: AgentRetrievedSourceFrom[];
    /** Retrieved: at most this many sources of each capability. */
    maxPerSource: number;
    /** Retrieved: the answer also cites with `[n]` markers. */
    markCited: boolean;
}

const isFrom = (value: unknown): value is AgentRetrievedSourceFrom =>
    typeof value === 'string' && (RETRIEVED_SOURCE_FROM as readonly string[]).includes(value);

/** What `config.citations` asks for; anything malformed reads as off. */
export function citationSettingsOf(value: unknown): CitationSettings {
    const base: CitationSettings = {
        mode: 'off',
        include: [...RETRIEVED_SOURCE_FROM],
        maxPerSource: DEFAULT_MAX_PER_SOURCE,
        markCited: false,
    };
    if (value === true) return { ...base, mode: 'cited' };
    if (!value || typeof value !== 'object' || Array.isArray(value)) return base;
    const settings = value as Partial<IAgentCitationSettings>;
    if (settings.mode === 'cited') return { ...base, mode: 'cited' };
    if (settings.mode !== 'retrieved') return base;
    const include = Array.isArray(settings.include)
        ? RETRIEVED_SOURCE_FROM.filter((from) => settings.include!.some((item) => isFrom(item) && item === from))
        : base.include;
    const max = typeof settings.maxPerSource === 'number' && Number.isInteger(settings.maxPerSource)
        ? Math.min(MAX_PER_SOURCE_LIMIT, Math.max(1, settings.maxPerSource))
        : DEFAULT_MAX_PER_SOURCE;
    return { mode: 'retrieved', include, maxPerSource: max, markCited: settings.markCited === true };
}

/** The model is told to cite with `[n]` and the tool results carry `[source n]` labels. */
export const citationLabelsOn = (settings: CitationSettings): boolean =>
    settings.mode === 'cited' || (settings.mode === 'retrieved' && settings.markCited);

/**
 * The stored value for these settings: `true` / `false` for off and cited (what agents have always stored), an object
 * for retrieved. Defaults are left out so an untouched setting does not read as a change.
 */
export function citationSettingsToStore(settings: CitationSettings): boolean | IAgentCitationSettings {
    if (settings.mode === 'off') return false;
    if (settings.mode === 'cited') return true;
    const allIncluded = RETRIEVED_SOURCE_FROM.every((from) => settings.include.includes(from));
    return {
        mode: 'retrieved',
        ...(allIncluded ? {} : { include: RETRIEVED_SOURCE_FROM.filter((from) => settings.include.includes(from)) }),
        ...(settings.maxPerSource !== DEFAULT_MAX_PER_SOURCE ? { maxPerSource: settings.maxPerSource } : {}),
        ...(settings.markCited ? { markCited: true } : {}),
    };
}
