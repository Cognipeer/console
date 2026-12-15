/**
 * An agent's own limits on its Web search capability (the `web_search` system binding's `config`): a safe-search
 * level the model cannot change, and the most results one call returns. Pure (no service imports), so validation,
 * the run and the agent editor read them the same way.
 */

export type WebSearchSafeSearch = 'off' | 'moderate' | 'strict';

export const WEB_SEARCH_SAFE_SEARCH_LEVELS: readonly WebSearchSafeSearch[] = ['off', 'moderate', 'strict'];

/** The most results one web search call may return (the tool's own ceiling). */
export const WEB_SEARCH_MAX_RESULTS = 50;

/** What a call returns when the model does not say. */
export const WEB_SEARCH_DEFAULT_COUNT = 10;

/** The binding's `config.safeSearch` when it is one of the levels. */
export const webSearchSafeSearchOf = (value: unknown): WebSearchSafeSearch | undefined =>
    value === 'off' || value === 'moderate' || value === 'strict' ? value : undefined;

/** The binding's `config.maxResults` when it is a whole number in range. */
export const webSearchMaxResultsOf = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= WEB_SEARCH_MAX_RESULTS ? value : undefined;
