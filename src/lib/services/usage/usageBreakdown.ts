/**
 * Usage breakdown — read-side grouping of `usage_daily` rollup rows by user
 * or agent.
 *
 * The rollup table is the only place per-request attribution (userId /
 * agentKey) survives aggregation, so any "who spent what" view reads from
 * here rather than the raw service logs. Rows are daily aggregates (small),
 * so grouping happens in JS.
 *
 * Attribution only exists from the deploy that introduced the rollup onward;
 * rows written by the backfill script carry '' dimensions and surface as the
 * "unattributed / legacy" bucket.
 */

import { getFlowsHost } from '@/enterprise/flows';
import { getDatabase, runWithTenantScope } from '@/lib/database';
import type { IUsageDaily } from '@/lib/database';

/**
 * `metadata.<key>` groups by one key of the free-form `metadata` bag callers
 * attach at tracing ingest time (e.g. `metadata.complexity`) — dynamic, no
 * schema change needed for a new key. Key format is validated where the
 * string is parsed from a request (`parseMetadataGroupByKey`); this type only
 * documents the shape.
 */
export type UsageBreakdownGroupBy = 'user' | 'agent' | `metadata.${string}`;

const METADATA_GROUP_BY_PREFIX = 'metadata.';
/** Same charset/length the ingest side enforces on metadata keys
 *  (see `sanitizeTracingMetadata` in `client-tracing.ts`). */
const METADATA_KEY_PATTERN = /^[a-zA-Z0-9_]{1,40}$/;

function metadataGroupByKey(groupBy: UsageBreakdownGroupBy): string | undefined {
  return groupBy.startsWith(METADATA_GROUP_BY_PREFIX)
    ? groupBy.slice(METADATA_GROUP_BY_PREFIX.length)
    : undefined;
}

/**
 * Parse+validate a `group_by`/`group_by_entity` request value of the form
 * `metadata.<key>` into its key, or `undefined` if it isn't that shape.
 * Callers MUST reject the request (400) when a value that merely starts with
 * `metadata.` fails this — never fall back to treating it as a literal id:
 * the key ends up in a Mongo `metadata.<key>` dot-path / row property lookup
 * downstream, so an unvalidated key is a query-injection surface.
 */
export function parseMetadataGroupByKey(value: string): string | undefined {
  if (!value.startsWith(METADATA_GROUP_BY_PREFIX)) return undefined;
  const key = value.slice(METADATA_GROUP_BY_PREFIX.length);
  return METADATA_KEY_PATTERN.test(key) ? key : undefined;
}

export interface UsageBreakdownEntry {
  /** userId or agentKey depending on groupBy; '' = unattributed. */
  id: string;
  /** Display name (user.name); undefined when the entity no longer exists. */
  name?: string;
  /** Secondary label: user email. */
  label?: string;
  /** Set on a row that stands for a flow: the usage of the hidden agents its "AI Agent" steps own. */
  flow?: { id: string; key: string; name: string };
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface UsageBreakdownTotals {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface UsageBreakdown {
  groupBy: UsageBreakdownGroupBy;
  fromDay?: string;
  toDay?: string;
  totals: UsageBreakdownTotals;
  entries: UsageBreakdownEntry[];
}

/** Format a Date as the rollup's UTC calendar day ('YYYY-MM-DD'). */
export function toUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Pure grouping over daily rollup rows: one entry per userId / agentKey,
 * sorted by cost descending, plus overall totals. Rows with an empty
 * dimension value collapse into a single '' entry (unattributed).
 */
export function groupUsageDailyRows(
  rows: Array<
    Pick<
      IUsageDaily,
      | 'userId'
      | 'requests'
      | 'errors'
      | 'inputTokens'
      | 'outputTokens'
      | 'totalTokens'
      | 'costUsd'
    > &
      Partial<Pick<IUsageDaily, 'agentKey' | 'metadata'>>
  >,
  groupBy: UsageBreakdownGroupBy,
): { totals: UsageBreakdownTotals; entries: UsageBreakdownEntry[] } {
  const metadataKey = metadataGroupByKey(groupBy);
  const byId = new Map<string, UsageBreakdownEntry>();
  const totals: UsageBreakdownTotals = {
    requests: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };

  for (const row of rows) {
    // Legacy rows predate the agentKey/metadata dimensions — treat missing as ''.
    const id =
      (groupBy === 'user'
        ? row.userId
        : metadataKey !== undefined
          ? row.metadata?.[metadataKey]
          : row.agentKey) ?? '';
    const entry = byId.get(id) ?? {
      id,
      requests: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    };
    entry.requests += row.requests ?? 0;
    entry.errors += row.errors ?? 0;
    entry.inputTokens += row.inputTokens ?? 0;
    entry.outputTokens += row.outputTokens ?? 0;
    entry.totalTokens += row.totalTokens ?? 0;
    entry.costUsd += row.costUsd ?? 0;
    byId.set(id, entry);

    totals.requests += row.requests ?? 0;
    totals.errors += row.errors ?? 0;
    totals.inputTokens += row.inputTokens ?? 0;
    totals.outputTokens += row.outputTokens ?? 0;
    totals.totalTokens += row.totalTokens ?? 0;
    totals.costUsd += row.costUsd ?? 0;
  }

  const entries = [...byId.values()].sort((a, b) => b.costUsd - a.costUsd);
  return { totals, entries };
}

/** Who stands in a bucket's `topUsers`, and how many of them. */
export const MAX_BUCKET_TOP_USERS = 5;

/**
 * What a bucket of {@link foldEntriesByUserAttribute} stands for: `value` = the people who have this department / cost centre,
 * `unassigned` = people who have none (a deleted person included), `no_user` = spend not attributed to a person.
 */
export type AttributeBucketKind = 'value' | 'unassigned' | 'no_user';

export interface AttributeBreakdownBucket {
  /** The attribute value; null for the two special buckets. */
  id: string | null;
  bucket: AttributeBucketKind;
  /** Distinct people with spend in the bucket (0 for `no_user`). */
  people: number;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
  /** The people who spent most in the bucket, by cost (at most {@link MAX_BUCKET_TOP_USERS}). */
  topUsers: Array<{ userId: string; name?: string; costUsd: number }>;
}

/**
 * Folds per-user breakdown entries (`groupBy: 'user'`, `''` = spend of no person) into buckets of one user attribute
 * (department or cost centre), sorted by cost descending.
 *
 * The rollup stores only the userId, so a person is placed by the value they have NOW: moving someone to another department
 * moves their whole past spend with them. Values are matched case-insensitively (the first spelling met, i.e. the one of the
 * costliest person, names the bucket), so "Sales" and "sales" are one bucket.
 *
 * Pure: `attributeOf` is the only lookup and answers undefined for a person who has no value (or no longer exists).
 */
export function foldEntriesByUserAttribute(
  entries: ReadonlyArray<UsageBreakdownEntry>,
  attributeOf: (userId: string) => string | undefined,
): { totals: UsageBreakdownTotals; buckets: AttributeBreakdownBucket[] } {
  const buckets = new Map<string, AttributeBreakdownBucket>();
  const totals: UsageBreakdownTotals = { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };

  for (const entry of entries) {
    let key: string;
    let bucket: AttributeBucketKind;
    let value: string | null = null;
    if (entry.id === '') {
      key = '\u0000no_user';
      bucket = 'no_user';
    } else {
      const attribute = attributeOf(entry.id)?.trim();
      if (attribute) {
        value = attribute;
        key = `value:${attribute.toLowerCase()}`;
        bucket = 'value';
      } else {
        key = '\u0000unassigned';
        bucket = 'unassigned';
      }
    }
    const into = buckets.get(key) ?? {
      id: value,
      bucket,
      people: 0,
      requests: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      topUsers: [],
    };
    into.requests += entry.requests ?? 0;
    into.errors += entry.errors ?? 0;
    into.inputTokens += entry.inputTokens ?? 0;
    into.outputTokens += entry.outputTokens ?? 0;
    into.totalTokens += entry.totalTokens ?? 0;
    into.costUsd += entry.costUsd ?? 0;
    if (bucket !== 'no_user') {
      into.people += 1;
      into.topUsers.push({ userId: entry.id, ...(entry.name ? { name: entry.name } : {}), costUsd: entry.costUsd ?? 0 });
    }
    buckets.set(key, into);

    totals.requests += entry.requests ?? 0;
    totals.errors += entry.errors ?? 0;
    totals.inputTokens += entry.inputTokens ?? 0;
    totals.outputTokens += entry.outputTokens ?? 0;
    totals.totalTokens += entry.totalTokens ?? 0;
    totals.costUsd += entry.costUsd ?? 0;
  }

  const folded = [...buckets.values()];
  for (const bucket of folded) {
    bucket.topUsers = bucket.topUsers.sort((a, b) => b.costUsd - a.costUsd).slice(0, MAX_BUCKET_TOP_USERS);
  }
  return { totals, buckets: folded.sort((a, b) => b.costUsd - a.costUsd) };
}

/**
 * Decorate breakdown entries with display names, read-side only. Users
 * resolve one-by-one via findUserById (unique ids, batched with
 * Promise.all). Missing or deleted users keep the raw id with name/label
 * undefined.
 *
 * Assumes the caller already bound the tenant DB. `_tenantId` is accepted
 * (but unused) for signature stability with callers built around the
 * broader entity-breakdown contract; this function no longer needs it now
 * that token-scoped resolution is gone.
 */
export async function resolveUsageEntityNames(
  entries: UsageBreakdownEntry[],
  groupBy: UsageBreakdownGroupBy,
  _tenantId: string,
): Promise<void> {
  const ids = [...new Set(entries.map((entry) => entry.id).filter((id) => id !== ''))];
  if (ids.length === 0) return;

  // Agent keys (and metadata values) are plain strings the caller sent —
  // there is no entity record to resolve; the key itself is the display name.
  if (groupBy === 'agent' || metadataGroupByKey(groupBy) !== undefined) {
    for (const entry of entries) {
      if (entry.id !== '') entry.name = entry.id;
    }
    if (groupBy === 'agent') await attributeOwnedAgentsToFlows(entries);
    return;
  }

  const db = await getDatabase();

  const users = await Promise.all(
    ids.map(async (id) => {
      try {
        return await db.findUserById(id);
      } catch {
        return null; // malformed/legacy id — keep raw id, name undefined
      }
    }),
  );
  const byId = new Map(
    users
      .filter((user): user is NonNullable<typeof user> => Boolean(user))
      .map((user) => [String(user._id), user]),
  );
  for (const entry of entries) {
    const user = byId.get(entry.id);
    if (user) {
      entry.name = user.name;
      entry.label = user.email;
    }
  }
}

/**
 * A hidden agent a flow owns is not an agent of its own: its usage is the flow's. The rows of the agents one
 * flow owns become one row, `Flow: <name>` (id `flow:<key>`), carrying the flow. Rows are changed in place.
 */
async function attributeOwnedAgentsToFlows(entries: UsageBreakdownEntry[]): Promise<void> {
  const keys = entries.filter((entry) => entry.id !== '' && !entry.flow).map((entry) => entry.id);
  if (keys.length === 0) return;
  const db = await getDatabase();
  const flows = new Map<string, { id: string; key: string; name: string } | null>();
  const flowOfAgentKey = new Map<string, { id: string; key: string; name: string }>();
  for (const key of keys) {
    // Only the keys flows mint can be owned; skip the lookup for the rest.
    if (!key.startsWith('flow-')) continue;
    try {
      const agent = await db.findAgentByKey(key);
      const owner = agent?.owner;
      if (!agent || owner?.kind !== 'flow') continue;
      let flow = flows.get(owner.flowId);
      if (flow === undefined) {
        const row = await getFlowsHost()?.describeFlow(
          { tenantDbName: db.getCurrentTenantDbName() ?? '', tenantId: agent.tenantId, projectId: agent.projectId },
          { id: owner.flowId },
        );
        flow = row ? { id: row.id, key: row.key, name: row.name } : null;
        flows.set(owner.flowId, flow);
      }
      // A flow that no longer exists keeps the agent's own row.
      if (flow) flowOfAgentKey.set(key, flow);
    } catch {
      // The row keeps its agent key.
    }
  }
  if (flowOfAgentKey.size === 0) return;
  const merged = new Map<string, UsageBreakdownEntry>();
  const rest: UsageBreakdownEntry[] = [];
  for (const entry of entries) {
    const flow = flowOfAgentKey.get(entry.id);
    if (!flow) {
      rest.push(entry);
      continue;
    }
    const id = `flow:${flow.key}`;
    const into = merged.get(id) ?? { id, name: `Flow: ${flow.name}`, flow, requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 };
    into.requests += entry.requests;
    into.errors += entry.errors;
    into.inputTokens += entry.inputTokens;
    into.outputTokens += entry.outputTokens;
    into.totalTokens += entry.totalTokens;
    into.costUsd += entry.costUsd;
    merged.set(id, into);
  }
  entries.splice(0, entries.length, ...[...rest, ...merged.values()].sort((a, b) => b.costUsd - a.costUsd));
}

export interface GetUsageBreakdownOptions {
  tenantDbName: string;
  tenantId: string;
  projectId?: string;
  /** Service slug, e.g. 'models'. */
  service: string;
  /** Service-local resource key, e.g. modelKey. Omit for all resources. */
  refKey?: string;
  /** Restrict to one agent's usage (agentKey dimension). */
  agentKey?: string;
  groupBy: UsageBreakdownGroupBy;
  from?: Date;
  to?: Date;
  /** false: leave `name` / `label` unset (the caller resolves them itself). Default true. */
  resolveNames?: boolean;
}

/** Rollup rows are daily aggregates; this bounds pathological reads only. */
const MAX_ROLLUP_ROWS = 20_000;

/**
 * Read `usage_daily` for one service/resource, group by user or agent and
 * resolve display names.
 */
export async function getUsageBreakdown(
  options: GetUsageBreakdownOptions,
): Promise<UsageBreakdown> {
  return runWithTenantScope(options.tenantDbName, async (db) => {
    const fromDay = options.from ? toUtcDay(options.from) : undefined;
    const toDay = options.to ? toUtcDay(options.to) : undefined;

    const rows = await db.listUsageDaily({
      projectId: options.projectId,
      service: options.service,
      refKey: options.refKey,
      agentKey: options.agentKey,
      fromDay,
      toDay,
      limit: MAX_ROLLUP_ROWS,
    });

    const { totals, entries } = groupUsageDailyRows(rows, options.groupBy);
    if (options.resolveNames !== false) await resolveUsageEntityNames(entries, options.groupBy, options.tenantId);

    return {
      groupBy: options.groupBy,
      fromDay,
      toDay,
      totals,
      entries,
    };
  });
}

export interface UsageServiceBreakdownEntry {
  /** Service slug, e.g. 'models' | 'websearch' | 'mcp'; '' = unattributed. */
  service: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface UsageServiceBreakdown {
  fromDay?: string;
  toDay?: string;
  totals: UsageBreakdownTotals;
  entries: UsageServiceBreakdownEntry[];
}

/**
 * Read `usage_daily` across ALL services and group by `service`. Unlike
 * {@link getUsageBreakdown} (which requires a single service slug and groups by
 * user/token), this reduces every rollup row by its `service` field to answer
 * "which service cost what". No new DB primitive — reuses `listUsageDaily`.
 */
export async function getUsageServiceBreakdown(
  ctx: { tenantDbName: string; tenantId: string; projectId?: string },
  options: { from?: Date; to?: Date } = {},
): Promise<UsageServiceBreakdown> {
  return runWithTenantScope(ctx.tenantDbName, async (db) => {
    const fromDay = options.from ? toUtcDay(options.from) : undefined;
    const toDay = options.to ? toUtcDay(options.to) : undefined;

    const rows = await db.listUsageDaily({
      projectId: ctx.projectId,
      fromDay,
      toDay,
      limit: MAX_ROLLUP_ROWS,
    });

    const byService = new Map<string, UsageServiceBreakdownEntry>();
    const totals: UsageBreakdownTotals = {
      requests: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    };

    for (const row of rows) {
      const service = row.service ?? '';
      const entry = byService.get(service) ?? {
        service,
        requests: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
      };
      entry.requests += row.requests ?? 0;
      entry.errors += row.errors ?? 0;
      entry.inputTokens += row.inputTokens ?? 0;
      entry.outputTokens += row.outputTokens ?? 0;
      entry.totalTokens += row.totalTokens ?? 0;
      entry.costUsd += row.costUsd ?? 0;
      byService.set(service, entry);

      totals.requests += row.requests ?? 0;
      totals.errors += row.errors ?? 0;
      totals.inputTokens += row.inputTokens ?? 0;
      totals.outputTokens += row.outputTokens ?? 0;
      totals.totalTokens += row.totalTokens ?? 0;
      totals.costUsd += row.costUsd ?? 0;
    }

    const entries = [...byService.values()].sort((a, b) => b.costUsd - a.costUsd);
    return { fromDay, toDay, totals, entries };
  });
}
