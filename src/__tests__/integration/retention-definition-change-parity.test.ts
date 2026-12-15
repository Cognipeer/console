/**
 * A content phase that clears more fields than before, through scheduled sweeps that keep their watermarks, on every
 * provider (SQLite, MongoDB, and PostgreSQL when PARITY_POSTGRES_URL is set). Content class 7 days.
 *
 * A watermark says that the rows of its range hold none of the phase's fields. When a phase gains a field (MCP and
 * tool error text, web search metadata), a watermark written under the old field list must not hide older rows that
 * still hold the new field: the first sweep after the change looks at them again. This holds for a watermark written
 * before watermarks named their definition (`legacy`) and for one written under an older definition later (`named`).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { DatabaseProvider } from '@/lib/database';
import { REDACTED_AT_COLUMN } from '@/lib/database/provider/retentionStamp';
import type { RetentionRedactField } from '@/lib/database/provider/types';
import {
  planWork,
  redactionWatermarkKey,
  runWork,
  type RetentionWorkItem,
  type Watermark,
  type WatermarkStore,
} from '@/lib/retention/engine';
import { emptyPolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import { getRetentionTargets } from '@/lib/retention/targets';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date('2026-10-23T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const POLICY: RetentionPolicyInput = { ...emptyPolicy(), classes: { content: 7 } };

/** The field each content phase gained, and the target it belongs to. */
const CASES = [
  { target: 'mcp_request_logs', added: 'errorMessage' },
  { target: 'tool_request_logs', added: 'errorMessage' },
  { target: 'websearch_run_logs', added: 'metadata' },
] as const;
type TargetId = (typeof CASES)[number]['target'];

async function at<T>(iso: string, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

type Row = Record<string, unknown>;
type RawHandle = {
  prepare?: (sql: string) => { all: () => Row[] };
  query?: (sql: string) => Promise<{ rows: Row[] }>;
  collection?: (name: string) => { find: (q: object) => { toArray: () => Promise<Row[]> } };
};

/** The table's rows of this test's tenant, as stored (no mapper): a cleared field reads absent, NULL or ''. */
async function stored(db: DatabaseProvider, table: string, tenantId: string): Promise<Row[]> {
  const handle = (db as unknown as { getTenantDb(): RawHandle }).getTenantDb();
  const kind = parityKindOf(db) ?? 'sqlite';
  const rows = kind === 'mongodb'
    ? await handle.collection!(table).find({}).toArray()
    : kind === 'sqlite'
      ? handle.prepare!(`SELECT * FROM ${table}`).all()
      : (await handle.query!(`SELECT * FROM "${table}"`)).rows;
  return rows.filter((row) => row.tenantId === tenantId);
}

const empty = (value: unknown) => value == null || value === '';

function memoryWatermarks(): WatermarkStore & { marks: Map<string, Watermark> } {
  const marks = new Map<string, Watermark>();
  return { marks, get: async (key) => marks.get(key), set: async (key, value) => { marks.set(key, value); } };
}

/**
 * The target's items as a sweep ran them before the phase gained `added`: the redaction without that field, its
 * watermark under the key of that time (`legacy`: the bare item key; `named`: the old definition's key).
 */
function oldPlan(target: TargetId, added: string, era: 'legacy' | 'named', now: Date): RetentionWorkItem[] {
  const definition = getRetentionTargets().find((t) => t.id === target)!;
  return planWork(POLICY, { mode: { kind: 'policy' }, now })
    .filter((item) => item.targetId === target)
    .map((item) => {
      if (item.action !== 'redact') return item;
      const fields = (item.fields ?? []).filter((f) => f.field !== added);
      return { ...item, fields, watermarkKey: era === 'legacy' ? item.key : redactionWatermarkKey(item.key, definition, fields) };
    });
}

describe('redactionWatermarkKey', () => {
  const target = { collection: 'mcp_request_logs', timeField: 'createdAt' };
  const fields: RetentionRedactField[] = [
    { field: 'requestPayload', clearTo: 'null' },
    { field: 'responsePayload', clearTo: 'null' },
  ];

  it('is the same for the same definition, whatever the field order, and changes with any part of it', () => {
    const key = redactionWatermarkKey('mcp_request_logs:0:all', target, fields);
    expect(key.startsWith('mcp_request_logs:0:all:')).toBe(true);
    expect(redactionWatermarkKey('mcp_request_logs:0:all', target, [...fields].reverse())).toBe(key);
    const changed = [
      redactionWatermarkKey('mcp_request_logs:0:all', target, [...fields, { field: 'errorMessage', clearTo: 'null' }]),
      redactionWatermarkKey('mcp_request_logs:0:all', target, [fields[0], { field: 'responsePayload', clearTo: 'empty' }]),
      redactionWatermarkKey('mcp_request_logs:0:all', target, [
        fields[0],
        { field: 'responsePayload', clearTo: 'null', keepAs: { field: 'errorType', derive: 'errorType' } },
      ]),
      redactionWatermarkKey('mcp_request_logs:0:all', { ...target, timeField: 'updatedAt' }, fields),
      redactionWatermarkKey('mcp_request_logs:0:all', { ...target, collection: 'tool_request_logs' }, fields),
    ];
    expect(new Set([key, ...changed]).size).toBe(changed.length + 1);
  });
});

describeForEachProvider('retention: a content phase that gained a field', (getDb) => {
  let tenantId = '';
  let tenantDbName = '';
  let run = 0;

  beforeEach(async () => {
    run += 1;
    const db = getDb();
    const slug = `defchange-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    tenantId = `t-${slug}`;
    tenantDbName = `tenant_${slug}`;
    await db.createTenant({ companyName: 'Definition change', slug, dbName: tenantDbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    await db.switchToTenant(tenantDbName);
  });

  const options = (watermarks: WatermarkStore) => ({
    dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, watermarks, tenant: { tenantDbName, tenantId },
  });

  /** One row 20 days old: past the 7 content days, well inside the telemetry days. */
  const seed = (db: DatabaseProvider, target: TargetId) => at(ago(20), async () => {
    if (target === 'mcp_request_logs') {
      await db.createMcpRequestLog({
        tenantId, projectId: 'p1', serverKey: 's1', toolName: 'echo', status: 'error', latencyMs: 1, callerType: 'public',
        requestPayload: { q: 'secret' }, errorMessage: 'secret error', transport: 'jsonrpc',
      } as never);
    } else if (target === 'tool_request_logs') {
      await db.createToolRequestLog({
        tenantId, projectId: 'p1', toolKey: 't1', actionKey: 'a', actionName: 'A', status: 'error', latencyMs: 1,
        requestPayload: { q: 'secret' }, errorMessage: 'secret error',
      } as never);
    } else {
      await db.createWebSearchRunLog({
        tenantId, projectId: 'p1', searchKey: 'web', driver: 'serp', query: 'secret', resultCount: 0, status: 'success', latencyMs: 1,
        answer: 'secret answer', metadata: { note: 'secret' },
      } as never);
    }
  });

  for (const { target, added } of CASES) {
    for (const era of ['legacy', 'named'] as const) {
      it(`${target}: a watermark of the old field list (${era} key) does not keep the ${added} of an older row`, async () => {
        const db = getDb();
        await seed(db, target);
        const watermarks = memoryWatermarks();

        // Before the change: the phase clears its other fields and moves its watermark past the row.
        expect((await runWork(db, oldPlan(target, added, era, NOW), options(watermarks))).errors).toBe(0);
        let [row] = await stored(db, target, tenantId);
        expect(empty(row[added])).toBe(false);
        expect(empty(row.requestPayload ?? row.answer)).toBe(true);
        expect([...watermarks.marks.keys()].some((key) => key.startsWith(`${target}:`))).toBe(true);

        // After the change: the next scheduled sweep, with the same watermarks, clears the new field of that row too.
        const later = planWork(POLICY, { mode: { kind: 'policy' }, now: new Date(NOW.getTime() + DAY) });
        expect((await runWork(db, later, options(watermarks))).errors).toBe(0);
        [row] = await stored(db, target, tenantId);
        expect(empty(row[added])).toBe(true);
        expect(row[REDACTED_AT_COLUMN]).toBeTruthy();
      });
    }
  }
});
