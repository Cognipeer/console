/**
 * "Show sources" in its retrieved mode: the agent lists what its tools returned (knowledge base documents with their
 * score, web results with their position, fetched pages, MCP resources) rather than only what the answer cited; the
 * stored setting, the registry's list, the answer's finalisation, the Responses wire, and the web search limits an
 * agent sets for itself. Plus the helpers behind the built-in capability sections.
 */
import { describe, expect, it } from 'vitest';
import {
    CitationRegistry,
    citeSource,
    finalizeCitations,
    retrievedSourcesWireOf,
    runWithCitations,
} from '@/lib/services/agents/citations';
import {
    DEFAULT_MAX_PER_SOURCE,
    citationLabelsOn,
    citationSettingsOf,
    citationSettingsToStore,
} from '@/lib/services/agents/citationSettings';
import {
    capabilityBinding,
    capabilityBindingOf,
    capabilityOfBinding,
    isCapabilityBinding,
    withCapabilityBinding,
} from '@/lib/services/agents/agentCapabilities';
import { labelWebSources, webSearchCallInput } from '@/lib/services/webSearch/agentTools';
import type { IAgentToolBinding } from '@/lib/database/provider/types.domain';

const doc = (documentId: string, score: number) => ({
    kind: 'file' as const,
    title: `${documentId}.pdf`,
    knowledge: { moduleKey: 'hr-kb', projectId: 'p1', documentId, fileName: `${documentId}.pdf` },
    tool: 'knowledge_search',
    retrieval: { from: 'knowledge' as const, score, snippet: `passage of ${documentId}`, query: 'leave' },
});
const page = (n: number, rank: number) => ({
    kind: 'url' as const,
    title: `Result ${n}`,
    url: `https://example.com/${n}`,
    tool: 'web_search',
    retrieval: { from: 'web_search' as const, rank },
});
const retrieved = (extra: Record<string, unknown> = {}) => citationSettingsOf({ mode: 'retrieved', ...extra });

describe('the stored setting', () => {
    it('reads true as cited, a mode object as that mode, anything else as off', () => {
        expect(citationSettingsOf(true).mode).toBe('cited');
        expect(citationSettingsOf(false).mode).toBe('off');
        expect(citationSettingsOf(undefined).mode).toBe('off');
        expect(citationSettingsOf({ mode: 'everything' }).mode).toBe('off');
        expect(citationSettingsOf({ mode: 'cited' }).mode).toBe('cited');
        expect(citationSettingsOf({ mode: 'retrieved' })).toEqual({
            mode: 'retrieved', include: ['knowledge', 'web_search', 'web_fetch', 'mcp'], maxPerSource: DEFAULT_MAX_PER_SOURCE, markCited: false,
        });
        expect(citationSettingsOf({ mode: 'retrieved', include: ['mcp', 'nope', 'knowledge'], maxPerSource: 99, markCited: true })).toEqual({
            mode: 'retrieved', include: ['knowledge', 'mcp'], maxPerSource: 20, markCited: true,
        });
    });

    it('stores off and cited as the booleans agents always had, retrieved without its defaults', () => {
        expect(citationSettingsToStore(citationSettingsOf(false))).toBe(false);
        expect(citationSettingsToStore(citationSettingsOf(true))).toBe(true);
        expect(citationSettingsToStore(retrieved())).toEqual({ mode: 'retrieved' });
        expect(citationSettingsToStore(retrieved({ include: ['knowledge'], maxPerSource: 3, markCited: true })))
            .toEqual({ mode: 'retrieved', include: ['knowledge'], maxPerSource: 3, markCited: true });
    });

    it('the model sees source numbers only when the answer cites', () => {
        expect(citationLabelsOn(citationSettingsOf(true))).toBe(true);
        expect(citationLabelsOn(retrieved())).toBe(false);
        expect(citationLabelsOn(retrieved({ markCited: true }))).toBe(true);
    });
});

describe('the retrieved list', () => {
    it('groups by origin; documents by score, web results by position; at most maxPerSource of each', () => {
        const registry = new CitationRegistry(0, retrieved({ maxPerSource: 2 }));
        registry.register(page(1, 3));
        registry.register(doc('a', 0.41));
        registry.register(page(2, 1));
        registry.register(doc('b', 0.92));
        registry.register(doc('c', 0.77));
        registry.register(page(3, 2));
        const list = registry.retrieved();
        expect(list.map((s) => [s.from, s.title])).toEqual([
            ['knowledge', 'b.pdf'], ['knowledge', 'c.pdf'],
            ['web_search', 'Result 2'], ['web_search', 'Result 3'],
        ]);
        expect(list[0]).toMatchObject({ score: 0.92, snippet: 'passage of b', query: 'leave' });
        expect(list[2]).toMatchObject({ rank: 1 });
        expect(list.some((s) => 'cited' in s)).toBe(false);
    });

    it('the same document found again keeps its best score and the passage that scored it', () => {
        const registry = new CitationRegistry(0, retrieved());
        registry.register(doc('a', 0.5));
        registry.register({ ...doc('a', 0.8), retrieval: { from: 'knowledge', score: 0.81234567, snippet: 'better passage' } });
        registry.register({ ...doc('a', 0.3), retrieval: { from: 'knowledge', score: 0.3, snippet: 'worse passage' } });
        expect(registry.retrieved()).toEqual([expect.objectContaining({ n: 1, score: 0.8123, snippet: 'better passage' })]);
    });

    it('lists only the origins the agent includes', () => {
        const registry = new CitationRegistry(0, retrieved({ include: ['web_search'] }));
        registry.register(doc('a', 0.9));
        registry.register(page(1, 1));
        expect(registry.retrieved().map((s) => s.from)).toEqual(['web_search']);
    });

    it('a cited source stays past the cap: its marker needs a row', () => {
        const registry = new CitationRegistry(0, retrieved({ maxPerSource: 1, markCited: true }));
        registry.register(doc('a', 0.9));
        const low = registry.register(doc('b', 0.2));
        const list = registry.retrieved(new Set([low]));
        expect(list.map((s) => [s.title, s.cited])).toEqual([['a.pdf', false], ['b.pdf', true]]);
    });
});

describe('a retrieved answer', () => {
    it('without markers: tools get no labels, the text is left as written, every retrieved source is kept', () => {
        const registry = new CitationRegistry(4, retrieved());
        const label = runWithCitations(registry, () => citeSource(doc('a', 0.7)));
        expect(label).toBe('');
        const out = finalizeCitations('Leave is 25 days [3].', registry);
        expect(out.text).toBe('Leave is 25 days [3].');
        expect(out.citations).toEqual([]);
        expect(out.citationSeq).toBe(5);
        expect(out.retrievedSources).toEqual([expect.objectContaining({ n: 5, from: 'knowledge', score: 0.7 })]);
    });

    it('with markers: labels as in the cited mode, markers out, each retrieved source says whether it was cited', () => {
        const registry = new CitationRegistry(0, retrieved({ markCited: true }));
        const labels = runWithCitations(registry, () => [citeSource(doc('a', 0.7)), citeSource(doc('b', 0.6))]);
        expect(labels).toEqual(['[source 1] ', '[source 2] ']);
        const out = finalizeCitations('Leave is 25 days [2].', registry);
        expect(out.text).toBe('Leave is 25 days.');
        expect(out.citations.map((s) => s.n)).toEqual([2]);
        expect(out.retrievedSources?.map((s) => [s.n, s.cited])).toEqual([[1, false], [2, true]]);
    });

    it('the cited mode keeps no retrieved list', () => {
        const registry = new CitationRegistry(0, citationSettingsOf(true));
        runWithCitations(registry, () => citeSource(doc('a', 0.7)));
        expect(finalizeCitations('Yes [1].', registry)).not.toHaveProperty('retrievedSources');
    });

    it('the Responses wire: retrieved_sources with ids, origin and details, never more than the message holds', () => {
        const registry = new CitationRegistry(0, retrieved());
        registry.register(doc('a', 0.7));
        registry.register(page(1, 2));
        const { retrievedSources } = finalizeCitations('ok', registry);
        expect(retrievedSourcesWireOf({ retrievedSources })).toEqual([
            {
                id: 'src_1', type: 'file', origin: 'knowledge', title: 'a.pdf', file_id: 'a', filename: 'a.pdf', knowledge_base: 'hr-kb',
                score: 0.7, snippet: 'passage of a', query: 'leave', tool: 'knowledge_search',
            },
            { id: 'src_2', type: 'url', origin: 'web_search', title: 'Result 1', url: 'https://example.com/1', rank: 2, tool: 'web_search' },
        ]);
        expect(retrievedSourcesWireOf(undefined)).toEqual([]);
    });
});

describe('web search as a retrieved source, within the agent limits', () => {
    it('keeps each result position, snippet and the query; labels titles only when the answer cites', () => {
        const result = {
            query: 'leave days',
            results: [
                { title: 'Leave', url: 'https://example.com/leave', snippet: '25 days' },
                { title: 'Holidays', url: 'https://example.com/holidays', snippet: 'public holidays', position: 7 },
            ],
        };
        const quiet = new CitationRegistry(0, retrieved());
        const unlabelled = runWithCitations(quiet, () => labelWebSources(result as never));
        expect(unlabelled.results.map((r) => r.title)).toEqual(['Leave', 'Holidays']);
        expect(quiet.retrieved().map((s) => [s.rank, s.snippet, s.query])).toEqual([[1, '25 days', 'leave days'], [7, 'public holidays', 'leave days']]);

        const citing = new CitationRegistry(0, citationSettingsOf(true));
        const labelled = runWithCitations(citing, () => labelWebSources(result as never));
        expect(labelled.results.map((r) => r.title)).toEqual(['[source 1] Leave', '[source 2] Holidays']);
    });

    it('caps the count and fixes the safe-search level the agent set; nothing set changes nothing', () => {
        expect(webSearchCallInput({ query: 'x', count: 30, safeSearch: 'off' as const }, { maxResults: 5, safeSearch: 'strict' }))
            .toEqual({ query: 'x', count: 5, safeSearch: 'strict' });
        expect(webSearchCallInput({ query: 'x', count: undefined }, { maxResults: 3 })).toEqual({ query: 'x', count: 3 });
        expect(webSearchCallInput({ query: 'x', count: 2 }, { maxResults: 3 })).toEqual({ query: 'x', count: 2 });
        expect(webSearchCallInput({ query: 'x', count: 30, safeSearch: 'off' as const }, {}))
            .toEqual({ query: 'x', count: 30, safeSearch: 'off' });
        // A malformed limit is ignored rather than trusted.
        expect(webSearchCallInput({ query: 'x', count: 30 }, { maxResults: 500, safeSearch: 'max' as never })).toEqual({ query: 'x', count: 30 });
    });
});

describe('the built-in capability bindings', () => {
    const jira: IAgentToolBinding = { source: 'mcp', sourceKey: 'jira', toolNames: ['search'] };
    const search = capabilityBinding('websearch', { providerKey: 'brave', safeSearch: 'strict', maxResults: undefined });

    it('are the system tools, with the empty settings left out', () => {
        expect(search).toEqual({ source: 'system', sourceKey: 'web_search', toolNames: ['web_search'], config: { providerKey: 'brave', safeSearch: 'strict' } });
        expect(capabilityBinding('websearch', { providerKey: '' })).toEqual({ source: 'system', sourceKey: 'web_search', toolNames: ['web_search'] });
        expect(capabilityOfBinding({ source: 'system', sourceKey: 'crawler' })?.id).toBe('webfetch');
        expect(capabilityOfBinding({ source: 'system', sourceKey: 'browser_use' })?.id).toBe('browser');
        expect(isCapabilityBinding(jira)).toBe(false);
        expect(isCapabilityBinding({ source: 'tool', sourceKey: 'web_search' })).toBe(false);
    });

    it('switching one on, changing it and off keeps every other binding in place', () => {
        const on = withCapabilityBinding([jira], 'websearch', search);
        expect(on).toEqual([jira, search]);
        expect(capabilityBindingOf(on, 'websearch')).toBe(search);
        const changed = capabilityBinding('websearch', { providerKey: 'tavily' });
        expect(withCapabilityBinding([search, jira], 'websearch', changed)).toEqual([changed, jira]);
        expect(withCapabilityBinding(on, 'websearch', undefined)).toEqual([jira]);
        expect(withCapabilityBinding(undefined, 'browser', undefined)).toEqual([]);
    });
});
