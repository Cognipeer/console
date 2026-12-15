/**
 * How one query of a Knowledge Engine module's history reads: the outcome badge of the tables, and the sections of the
 * detail drawer, for logs with every field and for logs written before a field existed.
 */

import { describe, expect, it } from 'vitest';
import type { RagQueryLogView } from '@/lib/api/queries/rag';
import {
  NOT_RECORDED,
  formatMs,
  formatScore,
  queryLogAskedBy,
  queryLogAskerLabel,
  queryLogOtherMetadata,
  queryLogOutcome,
  queryLogResults,
  queryLogRetrieval,
  queryLogTimings,
} from '@/components/rag/queryLogDetail';

const log = (over: Partial<RagQueryLogView> = {}): RagQueryLogView => ({
  _id: 'log-1',
  query: 'what is the leave policy',
  topK: 5,
  matchCount: 3,
  preFilterMatchCount: 4,
  topScore: 0.8123,
  avgScore: 0.71,
  minScoreApplied: 0.5,
  hybrid: true,
  latencyMs: 412,
  metadata: { embeddingMs: 120, vectorLatencyMs: 250 },
  userId: 'u-1',
  userName: 'Ayşe',
  actorType: 'user',
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});

const valueOf = (items: Array<{ label: string; value: string }>, label: string) =>
  items.find((item) => item.label === label)?.value;

describe('queryLogOutcome', () => {
  it('counts the matches of a query that found something', () => {
    expect(queryLogOutcome(log())).toEqual({ label: '3 matches', color: 'teal' });
    expect(queryLogOutcome(log({ matchCount: 1 }))).toEqual({ label: '1 match', color: 'teal' });
  });

  it('tells a threshold that emptied the answer from a content gap', () => {
    expect(queryLogOutcome(log({ matchCount: 0, preFilterMatchCount: 4 }))).toEqual({ label: '4 below min score', color: 'yellow' });
    expect(queryLogOutcome(log({ matchCount: 0, preFilterMatchCount: 0 }))).toEqual({ label: 'nothing retrieved', color: 'red' });
  });

  it('says nothing it cannot know of a log written before the pre-filter count', () => {
    expect(queryLogOutcome(log({ matchCount: 0, preFilterMatchCount: undefined }))).toEqual({ label: 'reason not recorded', color: 'gray' });
  });
});

describe('formatting', () => {
  it('writes scores with three decimals and durations in ms or s', () => {
    expect(formatScore(0.81234)).toBe('0.812');
    expect(formatScore(undefined)).toBe('—');
    expect(formatMs(412.4)).toBe('412 ms');
    expect(formatMs(2400)).toBe('2.4 s');
    expect(formatMs(12_400)).toBe('12 s');
    expect(formatMs(undefined)).toBe(NOT_RECORDED);
    expect(formatMs('12')).toBe(NOT_RECORDED);
  });
});

describe('the drawer sections', () => {
  it('gives the counts and scores, and no mean for a query that returned nothing', () => {
    const results = queryLogResults(log());
    expect(valueOf(results, 'Matches returned')).toBe('3');
    expect(valueOf(results, 'Retrieved before min score')).toBe('4');
    expect(valueOf(results, 'Min score')).toBe('0.50');
    expect(valueOf(results, 'Best retrieved score')).toBe('0.812');
    expect(valueOf(results, 'Average score returned')).toBe('0.710');

    const empty = queryLogResults(log({ matchCount: 0, avgScore: 0, preFilterMatchCount: undefined, minScoreApplied: undefined }));
    expect(valueOf(empty, 'Average score returned')).toBe('—');
    expect(valueOf(empty, 'Retrieved before min score')).toBe(NOT_RECORDED);
    expect(valueOf(empty, 'Min score')).toBe('none');
  });

  it('splits the time, with a rerank line only when a reranker ran', () => {
    expect(queryLogTimings(log()).map((item) => [item.label, item.value])).toEqual([
      ['Total', '412 ms'],
      ['Query embedding', '120 ms'],
      ['Vector search', '250 ms'],
    ]);
    const reranked = queryLogTimings(log({ metadata: { reranked: true, rerankLatencyMs: 90 } }));
    expect(valueOf(reranked, 'Rerank')).toBe('90 ms');
    expect(valueOf(reranked, 'Query embedding')).toBe(NOT_RECORDED);
  });

  it('says how the search ran: hybrid, the reranker, the access checks and the safety screening', () => {
    const plain = queryLogRetrieval(log({ hybrid: false }));
    expect(valueOf(plain, 'Search')).toBe('Vector only');
    expect(valueOf(plain, 'Reranker')).toBe('none');
    expect(valueOf(plain, 'Access checks')).toBeUndefined();

    const full = queryLogRetrieval(log({
      metadata: {
        reranked: true,
        rerankerKey: 'cohere-rerank',
        acl: { mode: 'post', dropped: 2, retried: true },
        safetyDropped: 1,
      },
    }));
    expect(valueOf(full, 'Search')).toBe('Hybrid (vector + keyword)');
    expect(valueOf(full, 'Reranker')).toBe('cohere-rerank');
    expect(valueOf(full, 'Access checks')).toBe('filtered after retrieval; 2 candidates removed, searched again');
    expect(valueOf(full, 'Safety screening')).toBe('1 passage withheld');

    expect(valueOf(queryLogRetrieval(log({ hybrid: undefined })), 'Search')).toBe(NOT_RECORDED);
  });

  it('names who asked: the reader in their own history, the person or the application in the whole log', () => {
    expect(valueOf(queryLogAskedBy(log(), 'own'), 'Asked by')).toBe('You');
    expect(valueOf(queryLogAskedBy(log(), 'all'), 'Asked by')).toBe('Ayşe');
    expect(valueOf(queryLogAskedBy(log({ userName: null }), 'all'), 'Asked by')).toBe('Unknown person');
    const app = queryLogAskedBy(log({ userId: undefined, userName: null, apiTokenId: 'tok-1', actorType: 'api_token' }), 'all');
    expect(valueOf(app, 'Asked by')).toBe('An application (no person)');
    expect(valueOf(app, 'Through')).toBe('API token');
    expect(valueOf(app, 'API token ID')).toBe('tok-1');
    expect(valueOf(app, 'User ID')).toBeUndefined();

    const delegated = queryLogAskedBy(log({ metadata: { via: { kind: 'delegated', issuer: 'https://idp.example' } } }), 'all');
    expect(valueOf(delegated, 'On behalf of a person, vouched for by')).toBe('https://idp.example');
  });

  it('keeps for the raw view only the metadata the sections do not say', () => {
    expect(queryLogOtherMetadata(log())).toBeNull();
    expect(queryLogOtherMetadata(log({ metadata: { embeddingMs: 1, custom: 'x' } }))).toEqual({ custom: 'x' });
  });

  it('labels the asker column of the table', () => {
    expect(queryLogAskerLabel(log())).toBe('Ayşe');
    expect(queryLogAskerLabel(log({ userName: null }))).toBe('Unknown person');
    expect(queryLogAskerLabel(log({ userId: undefined, userName: undefined, apiTokenId: 'tok' }))).toBe('Application');
    expect(queryLogAskerLabel(log({ userId: undefined, userName: undefined }))).toBe('—');
  });
});
