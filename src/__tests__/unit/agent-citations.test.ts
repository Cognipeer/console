/**
 * Citations: the turn's source registry, the markers the model writes, the stream filter that hides them, and the
 * annotations the Responses wire carries.
 */
import { describe, expect, it } from 'vitest';
import {
    CitationRegistry,
    citationAnnotationsOf,
    citationSeqOf,
    citationUrlOf,
    citeSource,
    createCitationStreamFilter,
    currentCitations,
    finalizeCitations,
    runWithCitations,
    stripCitationMarkers,
} from '@/lib/services/agents/citations';

const doc = (documentId: string, fileName = `${documentId}.pdf`) => ({
    kind: 'file' as const,
    title: fileName,
    knowledge: { moduleKey: 'hr-kb', projectId: 'p1', documentId, fileName },
    tool: 'knowledge_search',
});

describe('the source registry', () => {
    it('numbers sources from where the conversation left off; the same document or page keeps its number', () => {
        const registry = new CitationRegistry(4);
        expect(registry.register(doc('d1'))).toBe(5);
        expect(registry.register(doc('d2'))).toBe(6);
        expect(registry.register(doc('d1'))).toBe(5);
        expect(registry.register({ kind: 'url', title: 'Leave policy', url: 'https://example.com/leave' })).toBe(7);
        expect(registry.register({ kind: 'url', title: 'Again', url: 'https://example.com/leave' })).toBe(7);
        expect(registry.lastNumber).toBe(7);
        expect(registry.get(5)).toMatchObject({ n: 5, kind: 'file', title: 'd1.pdf', origin: 'tool', knowledge: { documentId: 'd1' } });
        expect(registry.get(7)?.title).toBe('Leave policy');
    });

    it('keeps only http(s) addresses, and gives a source without a title its address or a placeholder', () => {
        const registry = new CitationRegistry();
        const n = registry.register({ kind: 'url', title: '', url: 'javascript:alert(1)' });
        expect(registry.get(n)).not.toHaveProperty('url');
        expect(registry.get(n)?.title).toBe('Source 1');
        const m = registry.register({ kind: 'url', title: '  ', url: 'https://example.com/a b' });
        expect(registry.get(m)?.url).toBeUndefined();
        const k = registry.register({ kind: 'url', title: '', url: 'https://example.com/page' });
        expect(registry.get(k)?.title).toBe('https://example.com/page');
        expect(citationUrlOf('HTTP://Example.com/x')).toBe('http://example.com/x');
        expect(citationUrlOf(42)).toBeUndefined();
    });

    it('a provider can register its own citations (origin: provider)', () => {
        const registry = new CitationRegistry();
        registry.register({ ...doc('d9'), origin: 'provider' });
        expect(registry.get(1)?.origin).toBe('provider');
    });

    it('a tool labels what it registers only while a turn cites; a nested null scope turns citing off', () => {
        expect(citeSource(doc('d1'))).toBe('');
        const registry = new CitationRegistry(2);
        runWithCitations(registry, () => {
            expect(currentCitations()).toBe(registry);
            expect(citeSource(doc('d1'))).toBe('[source 3] ');
            expect(citeSource(doc('d1'))).toBe('[source 3] ');
            runWithCitations(null, () => {
                expect(currentCitations()).toBeUndefined();
                expect(citeSource(doc('d2'))).toBe('');
            });
        });
        expect(registry.size).toBe(1);
    });

    it('the conversation\'s highest number is the highest any earlier message issued', () => {
        expect(citationSeqOf(undefined)).toBe(0);
        expect(citationSeqOf([{}, { citationSeq: 3 }, { citationSeq: 7 }, { citationSeq: 'x' }, { citationSeq: 2.5 }])).toBe(7);
    });
});

describe('markers in the answer', () => {
    it('takes the markers and the spaces before them out, and says where each stood', () => {
        const { text, found } = stripCitationMarkers('Leave is 14 days [3]. Carry-over is allowed [3, 5][6].');
        expect(text).toBe('Leave is 14 days. Carry-over is allowed.');
        expect(found).toEqual([
            { offset: 16, numbers: [3] },
            { offset: 39, numbers: [3, 5] },
            { offset: 39, numbers: [6] },
        ]);
    });

    it('leaves code, links, link references and bracketed years alone', () => {
        const input = 'Use `arr[1]` here.\n```\nx = y[2]\n```\nSee [1](https://example.com) and [2]: ref, in [2024].';
        expect(stripCitationMarkers(input).text).toBe(input);
    });

    it('keeps cited sources in the order they are first cited, once each, and drops numbers it never issued', () => {
        const registry = new CitationRegistry(10);
        registry.register(doc('d1')); // 11
        registry.register(doc('d2')); // 12
        registry.register(doc('d3')); // 13, never cited
        const result = finalizeCitations('First [12]. Second [11, 99]. Again [12]. Made up [4].', registry);
        expect(result.text).toBe('First. Second. Again. Made up.');
        expect(result.citations.map((c) => c.n)).toEqual([12, 11]);
        expect(result.citationMarks).toEqual([{ offset: 5, n: 12 }, { offset: 13, n: 11 }, { offset: 20, n: 12 }]);
        expect(result.citationSeq).toBe(13);
    });

    it('without a registry the markers still go, and nothing is cited', () => {
        expect(finalizeCitations('Text [1].', undefined)).toEqual({ text: 'Text.', citations: [], citationMarks: [], citationSeq: 0 });
    });
});

describe('the stream filter', () => {
    const run = (chunks: string[]) => {
        let out = '';
        const filter = createCitationStreamFilter((text) => { out += text; });
        const seen: string[] = [];
        for (const chunk of chunks) {
            filter.push(chunk);
            seen.push(out);
        }
        filter.flush();
        return { out, seen };
    };

    it('streams the same text the message stores, however the markers are split', () => {
        const answer = 'Leave is 14 days [3]. Carry-over [3, 5] is allowed; see `a[1]` and [2024].';
        const expected = stripCitationMarkers(answer).text;
        for (const size of [1, 2, 3, 5, 8]) {
            const chunks: string[] = [];
            for (let i = 0; i < answer.length; i += size) chunks.push(answer.slice(i, i + size));
            expect(run(chunks).out).toBe(expected);
        }
    });

    it('never shows part of a marker, and holds back only what could still become one', () => {
        const { seen } = run(['Leave is 14 days', ' [', '3', ']', '. Next']);
        expect(seen).toEqual(['Leave is 14 days', 'Leave is 14 days', 'Leave is 14 days', 'Leave is 14 days', 'Leave is 14 days. Next']);
    });

    it('a bracket that turns out not to be a marker is handed on', () => {
        expect(run(['Values [a', 'b] and [1', '0 items'].map((s) => s)).out).toBe('Values [ab] and [10 items');
    });
});

describe('the Responses wire', () => {
    it('one annotation per mark: url_citation for a page, file_citation for a knowledge base document', () => {
        const registry = new CitationRegistry();
        registry.register(doc('d1', 'Leave policy.pdf'));
        registry.register({ kind: 'url', title: 'Gov page', url: 'https://example.gov/leave', tool: 'web_search' });
        registry.register({ kind: 'file', title: 'Opaque resource', tool: 'mcp_docs' });
        const message = finalizeCitations('A [1]. B [2]. C [3].', registry);
        expect(citationAnnotationsOf(message)).toEqual([
            { type: 'file_citation', file_id: 'd1', filename: 'Leave policy.pdf', index: 1 },
            { type: 'url_citation', url: 'https://example.gov/leave', title: 'Gov page', start_index: 4, end_index: 4 },
        ]);
        expect(citationAnnotationsOf(undefined)).toEqual([]);
    });
});
