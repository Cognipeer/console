/**
 * Agent SDK tool factory for the Web Search system tool.
 *
 * Unlike the browser tools this needs no session: each call is a single
 * `runWebSearch`, bound to the project and (optionally) one pinned instance
 * key. Omitting `providerKey` defers to `runWebSearch`'s own resolution —
 * the project's single active instance, or a clear error when there is none
 * or more than one.
 */

import { z } from 'zod';
import { createTool } from '@cognipeer/agent-sdk';
import { citeSource } from '@/lib/services/agents/citations';
import { runWebSearch } from './webSearchService';
import {
  WEB_SEARCH_DEFAULT_COUNT,
  WEB_SEARCH_MAX_RESULTS,
  webSearchMaxResultsOf,
  webSearchSafeSearchOf,
  type WebSearchSafeSearch,
} from './agentLimits';
import type { WebSearchResult } from './types';

interface WebSearchToolBindCtx {
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
  /** Instance key. Omit to use the project's single active instance. */
  providerKey?: string;
  /** The agent's own safe-search setting: the model cannot change it (the binding's `config.safeSearch`). */
  safeSearch?: WebSearchSafeSearch;
  /** The most results one call returns, whatever the model asks for (the binding's `config.maxResults`). */
  maxResults?: number;
}

const DEFAULT_RESULT_COUNT = WEB_SEARCH_DEFAULT_COUNT;

/**
 * In a turn that cites, each result page is a source: its title carries the `[source N]` label the answer cites. A
 * turn that lists what it retrieved also keeps the result's position, snippet and the query.
 */
export function labelWebSources(result: WebSearchResult): WebSearchResult {
  if (!Array.isArray(result.results)) return result;
  return {
    ...result,
    results: result.results.map((item, index) => {
      const label = item.url
        ? citeSource({
          kind: 'url',
          title: item.title || item.url,
          url: item.url,
          tool: 'web_search',
          retrieval: {
            from: 'web_search',
            rank: typeof item.position === 'number' && item.position >= 1 ? item.position : index + 1,
            ...(typeof item.score === 'number' ? { score: item.score } : {}),
            ...(item.snippet ? { snippet: item.snippet } : {}),
            ...(result.query ? { query: result.query } : {}),
          },
        })
        : '';
      return label ? { ...item, title: `${label}${item.title}` } : item;
    }),
  };
}

/**
 * The search a call runs: the model's arguments within the agent's limits. A fixed safe-search level replaces the
 * model's; the result count is capped at `maxResults` (the default count too, when the cap is lower).
 */
export function webSearchCallInput<T extends { count?: number; safeSearch?: WebSearchSafeSearch }>(
  input: T,
  limits: Pick<WebSearchToolBindCtx, 'safeSearch' | 'maxResults'>,
): T {
  const max = webSearchMaxResultsOf(limits.maxResults);
  const safeSearch = webSearchSafeSearchOf(limits.safeSearch);
  return {
    ...input,
    ...(max !== undefined ? { count: Math.min(input.count ?? DEFAULT_RESULT_COUNT, max) } : {}),
    ...(safeSearch ? { safeSearch } : {}),
  };
}

export function buildWebSearchAgentTools(ctx: WebSearchToolBindCtx) {
  const max = webSearchMaxResultsOf(ctx.maxResults) ?? WEB_SEARCH_MAX_RESULTS;
  const fixedSafeSearch = webSearchSafeSearchOf(ctx.safeSearch);
  return [createTool({
    name: 'web_search',
    description:
      'Search the web and return ranked results (title, url, snippet). Set includeAnswer to also get a synthesized answer when the instance has AI answers configured; otherwise results are returned without one.',
    schema: z.object({
      query: z.string().min(1),
      count: z.number().int().min(1).max(max).optional()
        .describe(`Max results to return (at most ${max}). Default ${Math.min(DEFAULT_RESULT_COUNT, max)}.`),
      language: z.string().optional().describe('ISO language override.'),
      country: z.string().optional().describe('Country/market override.'),
      // A safe-search level the agent fixes is not the model's to change: it is not offered.
      ...(fixedSafeSearch ? {} : { safeSearch: z.enum(['off', 'moderate', 'strict']).optional() }),
      includeAnswer: z.boolean().optional()
        .describe('Also return a synthesized answer interpreted from the results.'),
    }),
    func: async (input: { query: string; count?: number; language?: string; country?: string; safeSearch?: WebSearchSafeSearch; includeAnswer?: boolean }) => {
      try {
        return labelWebSources(await runWebSearch(ctx.tenantDbName, ctx.tenantId, ctx.projectId, {
          ...webSearchCallInput(input, ctx),
          providerKey: ctx.providerKey,
          source: 'api',
        }));
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  })];
}
