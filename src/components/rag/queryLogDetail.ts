/**
 * How one line of a Knowledge Engine module's query history reads: the outcome badge of the History and zero-result
 * tables, and the sections of the detail drawer. Pure functions (no React, no fetch), so the screens and their tests
 * share one wording.
 *
 * A log keeps what a query was and how it ran — counts, scores, timings, who asked it — but not the passages it
 * returned; logs written before a field existed simply lack it, and "not recorded" is said rather than a guess.
 */

import type { RagQueryLogView } from '@/lib/api/queries/rag';

export type QueryLogColor = 'teal' | 'yellow' | 'red' | 'gray';

export interface QueryLogOutcome {
  label: string;
  color: QueryLogColor;
}

/** One labelled value of a drawer section; `mono` for ids and numbers read as codes. */
export interface QueryLogDetailItem {
  label: string;
  value: string;
  mono?: boolean;
}

export const NOT_RECORDED = 'not recorded';

const plural = (count: number, one: string, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;

const numberOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * What a query came back with. A query the store answered and the threshold emptied is a tuning problem; one the
 * store never answered is a content gap. Logs written before the pre-filter count existed can say neither: absent is
 * not zero, and calling it a content gap sends the user looking for documents that may well be there.
 */
export function queryLogOutcome(log: Pick<RagQueryLogView, 'matchCount' | 'preFilterMatchCount'>): QueryLogOutcome {
  if (log.matchCount > 0) return { label: plural(log.matchCount, 'match', 'matches'), color: 'teal' };
  const preFilter = log.preFilterMatchCount;
  if (typeof preFilter !== 'number') return { label: 'reason not recorded', color: 'gray' };
  if (preFilter > 0) return { label: `${preFilter.toLocaleString()} below min score`, color: 'yellow' };
  return { label: 'nothing retrieved', color: 'red' };
}

/** A score as the tables write it: three decimals, or `—` when there is none. */
export function formatScore(score: number | undefined): string {
  return typeof score === 'number' && Number.isFinite(score) ? score.toFixed(3) : '—';
}

/** A duration in milliseconds: `840 ms`, `2.4 s`; `not recorded` when absent. */
export function formatMs(ms: unknown): string {
  const value = numberOf(ms);
  if (value === undefined) return NOT_RECORDED;
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(value < 10_000 ? 1 : 0)} s`;
}

/** The counts and scores of a query. */
export function queryLogResults(log: RagQueryLogView): QueryLogDetailItem[] {
  return [
    { label: 'Matches returned', value: log.matchCount.toLocaleString(), mono: true },
    {
      label: 'Retrieved before min score',
      value: typeof log.preFilterMatchCount === 'number' ? log.preFilterMatchCount.toLocaleString() : NOT_RECORDED,
      mono: typeof log.preFilterMatchCount === 'number',
    },
    { label: 'Top K', value: String(log.topK), mono: true },
    {
      label: 'Min score',
      value: typeof log.minScoreApplied === 'number' ? log.minScoreApplied.toFixed(2) : 'none',
      mono: typeof log.minScoreApplied === 'number',
    },
    { label: 'Best retrieved score', value: formatScore(log.topScore), mono: true },
    // A query that returned nothing has no mean to speak of (the log stores 0).
    { label: 'Average score returned', value: log.matchCount > 0 ? formatScore(log.avgScore) : '—', mono: true },
  ];
}

/** Where the time of a query went. The rerank line is there only when a reranker ran. */
export function queryLogTimings(log: RagQueryLogView): QueryLogDetailItem[] {
  const metadata = log.metadata ?? {};
  const items: QueryLogDetailItem[] = [
    { label: 'Total', value: formatMs(log.latencyMs), mono: true },
    { label: 'Query embedding', value: formatMs(metadata.embeddingMs), mono: true },
    { label: 'Vector search', value: formatMs(metadata.vectorLatencyMs), mono: true },
  ];
  if (metadata.reranked === true) items.push({ label: 'Rerank', value: formatMs(metadata.rerankLatencyMs), mono: true });
  return items;
}

const ACL_MODES: Record<string, string> = {
  none: 'the reader could read no document',
  all: 'every document was readable',
  in: 'readable documents filtered in the vector store',
  nin: 'unreadable documents filtered in the vector store',
  post: 'filtered after retrieval',
};

/** How the search ran: dense or hybrid, a reranker, the access checks, the safety screening. */
export function queryLogRetrieval(log: RagQueryLogView): QueryLogDetailItem[] {
  const metadata = log.metadata ?? {};
  const items: QueryLogDetailItem[] = [
    {
      label: 'Search',
      value: log.hybrid === true ? 'Hybrid (vector + keyword)' : log.hybrid === false ? 'Vector only' : NOT_RECORDED,
    },
    {
      label: 'Reranker',
      value: metadata.reranked === true
        ? (typeof metadata.rerankerKey === 'string' && metadata.rerankerKey ? metadata.rerankerKey : 'yes')
        : 'none',
      mono: metadata.reranked === true && typeof metadata.rerankerKey === 'string',
    },
  ];
  const acl = recordOf(metadata.acl);
  if (acl) {
    const mode = typeof acl.mode === 'string' ? (ACL_MODES[acl.mode] ?? acl.mode) : NOT_RECORDED;
    const dropped = numberOf(acl.dropped) ?? 0;
    const notes = [
      dropped > 0 ? `${plural(dropped, 'candidate')} removed` : null,
      acl.retried === true ? 'searched again' : null,
      acl.fellBack === true ? 'fell back to filtering after retrieval' : null,
    ].filter((note): note is string => note !== null);
    items.push({ label: 'Access checks', value: notes.length > 0 ? `${mode}; ${notes.join(', ')}` : mode });
  }
  const safetyDropped = numberOf(metadata.safetyDropped);
  if (safetyDropped !== undefined && safetyDropped > 0) {
    items.push({ label: 'Safety screening', value: `${plural(safetyDropped, 'passage')} withheld` });
  }
  return items;
}

const ACTOR_TYPES: Record<string, string> = {
  user: 'Person (console)',
  api_token: 'API token',
  system: 'System',
};

/**
 * Who asked. In a reader's own history every query is theirs; in the whole log the server names the person when it
 * could (`userName`). An application's token that acted for a person is said as such (`via`).
 */
export function queryLogAskedBy(log: RagQueryLogView, scope: 'all' | 'own'): QueryLogDetailItem[] {
  const person = scope === 'own'
    ? 'You'
    : log.userName || (log.userId ? 'Unknown person' : log.apiTokenId ? 'An application (no person)' : NOT_RECORDED);
  const items: QueryLogDetailItem[] = [{ label: 'Asked by', value: person }];
  if (log.actorType) items.push({ label: 'Through', value: ACTOR_TYPES[log.actorType] ?? log.actorType });
  const via = recordOf(log.metadata?.via);
  if (via && typeof via.issuer === 'string' && via.issuer) {
    items.push({ label: 'On behalf of a person, vouched for by', value: via.issuer, mono: true });
  }
  if (log.userId) items.push({ label: 'User ID', value: log.userId, mono: true });
  if (log.apiTokenId) items.push({ label: 'API token ID', value: log.apiTokenId, mono: true });
  return items;
}

/** The metadata keys the sections above already say. */
const SHOWN_METADATA = new Set(['embeddingMs', 'vectorLatencyMs', 'rerankLatencyMs', 'reranked', 'rerankerKey', 'acl', 'safetyDropped', 'via']);

/** Whatever else the log's metadata holds, for the raw view; null when nothing is left. */
export function queryLogOtherMetadata(log: RagQueryLogView): Record<string, unknown> | null {
  const rest = Object.entries(log.metadata ?? {}).filter(([key]) => !SHOWN_METADATA.has(key));
  return rest.length > 0 ? Object.fromEntries(rest) : null;
}

/** The name the History table gives the asker of a row: the person's name, or what kind of caller it was. */
export function queryLogAskerLabel(log: RagQueryLogView): string {
  if (log.userName) return log.userName;
  if (log.userId) return 'Unknown person';
  if (log.apiTokenId) return 'Application';
  return '—';
}
