/**
 * The content phases on every provider (SQLite, MongoDB, and Postgres when PARITY_POSTGRES_URL is set), through the
 * real engine (planWork + runWork, two rows a batch), with the content class at 7 days and the trace class at 180
 * (so the rows below are cleared, not deleted):
 * - a finished agent run loses its input, answer, variables, payload and callback secret, keeps its status and
 *   reason codes; a run in flight, waiting for an approval, or owing a callback is left alone; a second run changes
 *   nothing;
 * - a trace session loses its error text, config and agent definition, keeps its name, metadata and counters;
 * - the agent session event log goes at the content days but never before SESSION_EVENT_MIN_DAYS, in a policy run
 *   and in a manual purge;
 * - MCP and tool error text, browser session URL and title, web search metadata are cleared;
 * - a guardrail evaluation loses its text, its message and its findings, keeps a shell of each finding (type,
 *   category, severity, action), which the history and its counts read in place of the findings;
 * - crawl runs are deleted at the jobs days, never one still queued or running;
 * - every cleared row carries `redactedAt`; a row left alone does not.
 */
import { beforeEach, expect, it, vi } from 'vitest';

import type { DatabaseProvider } from '@/lib/database';
import { REDACTED_AT_COLUMN } from '@/lib/database/provider/retentionStamp';
import { planWork, runWork, type RetentionMode } from '@/lib/retention/engine';
import { emptyPolicy, type RetentionPolicyInput } from '@/lib/retention/policy';
import { SESSION_EVENT_MIN_DAYS } from '@/lib/retention/targets';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date('2026-10-23T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();
const POLICY: RetentionPolicyInput = { ...emptyPolicy(), classes: { content: 7, trace: 180 } };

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
const by = (rows: Row[], field: string) => new Map(rows.map((row) => [String(row[field]), row]));

describeForEachProvider('retention content phases', (getDb) => {
  let tenantId = '';
  let tenantDbName = '';
  let run = 0;

  beforeEach(async () => {
    run += 1;
    const db = getDb();
    const slug = `content-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    tenantId = `t-${slug}`;
    tenantDbName = `tenant_${slug}`;
    await db.createTenant({ companyName: 'Content', slug, dbName: tenantDbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    await db.switchToTenant(tenantDbName);
  });

  const sweep = (db: DatabaseProvider, mode: RetentionMode = { kind: 'policy' }) => runWork(
    db,
    planWork(POLICY, { mode, now: NOW }),
    { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000, tenant: { tenantDbName, tenantId } },
  );

  it('clears finished agent runs only, keeps their status and reason codes, and is idempotent', async () => {
    const db = getDb();
    const make = (conversationId: string, status: string, extra: Row = {}) => at(ago(20), () => db.createAgentRun({
      mode: 'background', tenantId, tenantDbName, projectId: 'p1', agentKey: 'bot', conversationId, status,
      userMessage: `secret ${conversationId}`, attachments: [{ name: 'a.pdf' }], runtimeContext: { k: 'v' },
      result: { text: 'answer' }, errorMessage: 'stack', metadata: { label: 'x' }, variables: { name: 'Ada' },
      literalVariables: { a: 1 }, triggerData: { body: 'payload' }, callbackSecret: 'shh', callbackUrl: 'https://cb',
      errorReason: 'model_error', callbackAttempts: 0, queueGeneration: 1,
      // The content days count from the run's end.
      ...(['succeeded', 'failed', 'canceled'].includes(status) ? { completedAt: new Date(ago(20)) } : {}),
      ...extra,
    } as never));
    await make('done', 'succeeded', { callbackStatus: 'delivered' });
    await make('failed', 'failed');
    await make('owed', 'succeeded', { callbackStatus: 'pending' });
    await make('running', 'running');
    await make('approval', 'requires_action');
    await at(ago(3), () => db.createAgentRun({
      mode: 'background', tenantId, tenantDbName, projectId: 'p1', agentKey: 'bot', conversationId: 'fresh', status: 'succeeded',
      userMessage: 'secret fresh', callbackAttempts: 0, queueGeneration: 1, completedAt: new Date(ago(3)),
    } as never));

    const first = await sweep(db);
    expect(first.errors).toBe(0);
    expect(first.items.find((item) => item.targetId === 'agent_runs')).toMatchObject({ affected: 2 });

    const runs = by(await stored(db, 'agent_runs', tenantId), 'conversationId');
    for (const id of ['done', 'failed']) {
      const row = runs.get(id)!;
      expect(row.userMessage, id).toBe('');
      for (const field of ['attachments', 'runtimeContext', 'result', 'errorMessage', 'metadata', 'variables', 'literalVariables', 'triggerData', 'callbackSecret']) {
        expect(empty(row[field]), `${id}.${field}`).toBe(true);
      }
      expect([row.status, row.errorReason, row.callbackUrl, row.agentKey], id).toEqual([id === 'done' ? 'succeeded' : 'failed', 'model_error', 'https://cb', 'bot']);
      expect(row[REDACTED_AT_COLUMN], id).toBeTruthy();
    }
    for (const id of ['owed', 'running', 'approval', 'fresh']) {
      const row = runs.get(id)!;
      expect(row.userMessage, id).toBe(`secret ${id}`);
      expect(empty(row[REDACTED_AT_COLUMN]), id).toBe(true);
    }
    expect(empty(runs.get('owed')!.callbackSecret)).toBe(false);

    const second = await sweep(db);
    expect([second.errors, second.items.find((item) => item.targetId === 'agent_runs')?.affected]).toEqual([0, 0]);
  });

  it('clears a trace session\'s error text, config and agent definition and keeps its name, metadata and counters', async () => {
    const db = getDb();
    const session = (sessionId: string, days: number) => at(ago(days), () => db.createAgentTracingSession({
      sessionId, tenantId, projectId: 'p1', agentName: 'support', status: 'error', startedAt: new Date(), endedAt: new Date(),
      totalEvents: 3, errors: [{ message: 'secret stack' }], config: { prompt: 'secret' }, agent: { instructions: 'secret' },
      metadata: { team: 'a' }, summary: { totalTokens: 9 },
    } as never));
    await session('old', 20);
    await session('new', 3);

    expect((await sweep(db)).errors).toBe(0);

    const sessions = by(await stored(db, 'agent_tracing_sessions', tenantId), 'sessionId');
    const old = sessions.get('old')!;
    for (const field of ['errors', 'config', 'agent']) expect(empty(old[field]), field).toBe(true);
    expect(old.agentName).toBe('support');
    expect(old.metadata).toBeTruthy();
    expect(old.summary).toBeTruthy();
    expect(Number(old.totalEvents)).toBe(3);
    expect(old[REDACTED_AT_COLUMN]).toBeTruthy();
    expect(empty(sessions.get('new')!.config)).toBe(false);
  });

  it(`keeps the agent session event log at least ${SESSION_EVENT_MIN_DAYS} days, in a policy run and a manual purge`, async () => {
    const db = getDb();
    const event = (seq: number, days: number) => ({
      tenantId, projectId: 'p1', agentKey: 'bot', conversationId: 'c1', seq, type: 'agent.message', data: { text: `secret ${seq}` },
      createdAt: new Date(ago(days)), expiresAt: new Date(NOW.getTime() + 365 * DAY),
    });
    await db.appendAgentSessionEvents([event(1, SESSION_EVENT_MIN_DAYS + 5), event(2, SESSION_EVENT_MIN_DAYS - 2), event(3, 10), event(4, 1)] as never);

    const policy = await sweep(db);
    expect(policy.errors).toBe(0);
    expect(policy.items.find((item) => item.targetId === 'agent_session_events')).toMatchObject({ action: 'delete', days: SESSION_EVENT_MIN_DAYS, affected: 1 });
    const seqs = async () => (await stored(db, 'agent_session_events', tenantId)).map((row) => Number(row.seq)).sort();
    expect(await seqs()).toEqual([2, 3, 4]);

    // A manual purge of everything older than a day still leaves the event log its floor.
    await at(ago(SESSION_EVENT_MIN_DAYS + 3), () => db.appendAgentSessionEvents([event(5, SESSION_EVENT_MIN_DAYS + 3)] as never));
    const purge = await sweep(db, { kind: 'olderThan', days: 1 });
    expect(purge.errors).toBe(0);
    expect(await seqs()).toEqual([2, 3, 4]);
  });

  it('clears MCP and tool error text, browser session URL and title, web search metadata, and stamps each row', async () => {
    const db = getDb();
    await at(ago(20), async () => {
      await db.createMcpRequestLog({
        tenantId, projectId: 'p1', serverKey: 's1', toolName: 'echo', status: 'error', latencyMs: 1, callerType: 'public',
        requestPayload: { q: 'secret' }, errorMessage: 'secret error', transport: 'jsonrpc',
      } as never);
      await db.createToolRequestLog({
        tenantId, projectId: 'p1', toolKey: 't1', actionKey: 'a', actionName: 'A', status: 'error', latencyMs: 1,
        requestPayload: { q: 'secret' }, errorMessage: 'secret error',
      } as never);
      await db.createBrowserSession({
        tenantId, projectId: 'p1', browserId: 'b1', sessionKey: 'k1', status: 'closed', config: { headless: true }, createdBy: 'u1',
        currentUrl: 'https://secret.example/path', pageTitle: 'Secret title', lastScreenshot: 'data:image/png;base64,AAAA',
      } as never);
      await db.createWebSearchRunLog({
        tenantId, projectId: 'p1', searchKey: 'web', driver: 'serp', query: 'secret', resultCount: 0, status: 'success', latencyMs: 1,
        metadata: { note: 'secret' },
      } as never);
    });

    expect((await sweep(db)).errors).toBe(0);

    const [mcp] = await stored(db, 'mcp_request_logs', tenantId);
    expect([empty(mcp.errorMessage), empty(mcp.requestPayload), mcp.toolName, mcp.status]).toEqual([true, true, 'echo', 'error']);
    const [tool] = await stored(db, 'tool_request_logs', tenantId);
    expect([empty(tool.errorMessage), empty(tool.requestPayload), tool.actionName, tool.status]).toEqual([true, true, 'A', 'error']);
    const [browser] = await stored(db, 'browser_sessions', tenantId);
    expect([empty(browser.currentUrl), empty(browser.pageTitle), empty(browser.lastScreenshot), browser.sessionKey, browser.status])
      .toEqual([true, true, true, 'k1', 'closed']);
    const [search] = await stored(db, 'websearch_run_logs', tenantId);
    expect([empty(search.metadata), empty(search.query), search.driver]).toEqual([true, true, 'serp']);
    for (const row of [mcp, tool, browser, search]) expect(row[REDACTED_AT_COLUMN]).toBeTruthy();
  });

  it('clears a guardrail evaluation\'s text and finding messages, keeps each finding\'s shell for the history and its counts', async () => {
    const db = getDb();
    const findings = [
      { type: 'custom', category: 'policy', severity: 'high', message: 'The text says "my card is 4111"', action: 'block', block: true, value: '41…(4 chars)' },
      { type: 'pii', category: 'email', severity: 'medium', message: 'Email detected: jane@example.com', action: 'redact', block: false, confidence: 0.9 },
    ];
    await at(ago(20), () => db.createGuardrailEvaluationLog({
      tenantId, projectId: 'p1', guardrailId: 'g1', guardrailKey: 'gk', guardrailName: 'Guard', guardrailType: 'custom',
      target: 'input', action: 'block', passed: false, findings, inputText: 'my card is 4111', message: findings[0].message,
    } as never));

    expect((await sweep(db)).errors).toBe(0);

    const [row] = await stored(db, 'guardrail_evaluation_logs', tenantId);
    expect([empty(row.inputText), empty(row.message), empty(row.findings), row.guardrailName]).toEqual([true, true, true, 'Guard']);
    const shells = typeof row.findingShells === 'string' ? JSON.parse(row.findingShells) : row.findingShells;
    expect(shells).toEqual([
      { type: 'custom', category: 'policy', severity: 'high', action: 'block', block: true },
      { type: 'pii', category: 'email', severity: 'medium', action: 'redact', block: false, confidence: 0.9 },
    ]);
    expect(row[REDACTED_AT_COLUMN]).toBeTruthy();

    // The history reads the shells in place of the findings; the counts by type and severity still add up.
    const [listed] = await db.listGuardrailEvaluationLogs('g1', { limit: 5 });
    expect(listed.findings.map((f) => [f.type, f.severity, f.message])).toEqual([['custom', 'high', ''], ['pii', 'medium', '']]);
    expect(JSON.stringify(listed)).not.toMatch(/4111|jane@example\.com/);
    const totals = await db.aggregateGuardrailEvaluations('g1', {});
    expect(totals.findingsByType).toEqual({ custom: 1, pii: 1 });
    expect(totals.findingsBySeverity).toEqual({ high: 1, medium: 1 });

    // A second run finds nothing left to clear.
    const again = await sweep(db);
    expect(again.errors).toBe(0);
    const [after] = await stored(db, 'guardrail_evaluation_logs', tenantId);
    expect(after.findingShells).toEqual(row.findingShells);
  });

  it('deletes crawl runs past the jobs days, never one still queued or running', async () => {
    const db = getDb();
    const job = (status: string, crawlerKey: string) => db.createCrawlJob({
      tenantId, projectId: 'p1', crawlerKey, trigger: 'manual', triggerActor: 'u1', planSnapshot: {} as never, status: status as never,
      pagesDiscovered: 0, pagesProcessed: 0, filesProcessed: 0, errorsCount: 0, createdBy: 'u1',
    });
    await at(ago(120), async () => {
      await job('succeeded', 'old-done');
      await job('running', 'old-running');
    });
    await at(ago(10), () => job('failed', 'recent'));

    expect((await sweep(db)).errors).toBe(0);

    const left = (await stored(db, 'crawl_jobs', tenantId)).map((r) => r.crawlerKey).sort();
    expect(left).toEqual(['old-running', 'recent']);
  });

  it('a guardrail evaluation without findings reads back with none once its text is cleared', async () => {
    const db = getDb();
    await at(ago(20), () => db.createGuardrailEvaluationLog({
      tenantId, guardrailId: 'g2', guardrailKey: 'gk', guardrailName: 'Guard', guardrailType: 'custom',
      target: 'input', action: 'warn', passed: true, findings: [], inputText: 'x',
    } as never));
    expect((await sweep(db)).errors).toBe(0);
    const [row] = await stored(db, 'guardrail_evaluation_logs', tenantId);
    expect([empty(row.inputText), empty(row.findings)]).toEqual([true, true]);
    const [listed] = await db.listGuardrailEvaluationLogs('g2', { limit: 5 });
    expect([listed.passed, listed.findings]).toEqual([true, []]);
  });
});
