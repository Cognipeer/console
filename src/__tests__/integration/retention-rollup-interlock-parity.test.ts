/**
 * The rollup interlock of the retention engine on every provider, with the
 * production targets only (no test target is registered): trace sessions (and
 * their events, by cascade) are deleted only up to what the daily tracing
 * rollup holds, while the content of those same rows still expires: the
 * session's error text and client records, and each step's sections, metadata
 * and error. The held delete reaches the provider as a cut-off at the epoch,
 * and the redaction as a lower bound at the epoch: both must behave the same
 * on SQLite, MongoDB and PostgreSQL.
 *
 * Rows are written now; the plan runs 60 days later, so they are past the
 * trace and content durations (30 days each by default) without writing old
 * timestamps.
 */
import { beforeEach, expect, it } from 'vitest';

import type { DatabaseProvider, IAgentTracingEvent } from '@/lib/database';
import type { RetentionFilter, RetentionRedactField } from '@/lib/database/provider/types';
import { classActs, planWork, planWorkForTenant, runWork, type PlanOptions } from '@/lib/retention/engine';
import { emptyPolicy } from '@/lib/retention/policy';
import { TRACING_DAILY_ROLLUP, getRetentionTargets } from '@/lib/retention/targets';
import { describeForEachProvider } from './db-parity.helper';

const DAY = 86_400_000;
const later = (days: number) => new Date(Date.now() + days * DAY);

const contentOf = (id: string): RetentionRedactField[] =>
  getRetentionTargets().find((t) => t.id === id)?.phases.find((p) => p.class === 'content' && p.action === 'redact')?.fields ?? [];

const SECTIONS = [
  { kind: 'message', role: 'user', label: 'Prompt', content: 'SECRET prompt' },
  { kind: 'tool_call', tool: 'search', direction: 'input', arguments: { q: 'SECRET query' } },
];
const SHELLS = [
  { kind: 'message', role: 'user', label: 'Prompt' },
  { kind: 'tool_call', tool: 'search', direction: 'input' },
];

it('the production session and step targets carry a content phase (no probe needed)', () => {
  expect(contentOf('agent_tracing_sessions').map((f) => f.field)).toEqual(['errors', 'config', 'agent']);
  expect(contentOf('agent_tracing_events').map((f) => f.field)).toEqual(['sections', 'metadata', 'error']);
  expect(getRetentionTargets().find((t) => t.id === 'agent_tracing_sessions')?.rolledUpInto).toBe(TRACING_DAILY_ROLLUP);
});

describeForEachProvider('Retention rollup interlock', (getDb) => {
  let tenantId = '';
  let tenantDbName = '';
  let projectId = '';
  let sessionIds: string[] = [];

  beforeEach(async () => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    const slug = `retention-${unique}`;
    tenantDbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Retention', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' });
    await db.switchToTenant(tenantDbName);
    tenantId = String(tenant._id);
    projectId = `proj-${unique}`;
    sessionIds = [`s1-${unique}`, `s2-${unique}`];
    for (const sessionId of sessionIds) {
      await db.createAgentTracingSession({
        sessionId, tenantId, projectId, agentName: 'A', status: 'error', startedAt: new Date(),
        errors: [{ message: 'SECRET error' }],
        config: { systemPrompt: 'SECRET config' },
        agent: { name: 'A', model: 'm', instructions: 'SECRET agent' },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      await db.createAgentTracingEvent({
        sessionId, tenantId, projectId, id: `e-${sessionId}`, type: 'ai_call', status: 'error', sequence: 1, timestamp: new Date(),
        sections: SECTIONS as IAgentTracingEvent['sections'], metadata: { prompt: 'SECRET metadata' },
        error: { type: 'ToolTimeout', message: 'SECRET message' },
      });
    }
  });

  const everything: RetentionFilter = { timeField: 'createdAt', before: later(365) };
  const count = (db: DatabaseProvider, collection: string) => db.retentionCount(collection, everything);
  /** Rows that still hold content: [sessions, steps]. */
  const withContent = async (db: DatabaseProvider) => [
    await db.retentionCountRedactable('agent_tracing_sessions', everything, contentOf('agent_tracing_sessions')),
    await db.retentionCountRedactable('agent_tracing_events', everything, contentOf('agent_tracing_events')),
  ];
  /** Plans as the scheduler and the purge do: the coverage is read from the tenant (none here) unless given. */
  const run = async (db: DatabaseProvider, options: Omit<PlanOptions, 'now' | 'acts' | 'rollupCoverage'>, coverage?: Date) => {
    const now = later(60);
    const items = coverage
      ? planWork(emptyPolicy(), { ...options, now, acts: classActs(false), rollupCoverage: { [TRACING_DAILY_ROLLUP]: coverage } })
      : await planWorkForTenant(db, emptyPolicy(), { ...options, now, acts: classActs(false) });
    // With the tenant, as the scheduler runs it: targets deleted through their service (memory past its TTL) need it.
    return runWork(db, items, { dryRun: false, batchSize: 1, deadline: Date.now() + 60_000, tenant: { tenantDbName, tenantId } });
  };

  /** Neither the sessions nor their steps hold content any more, and both still read as a trace. */
  async function expectContentGone(db: DatabaseProvider) {
    expect(await withContent(db)).toEqual([0, 0]);
    for (const sessionId of sessionIds) {
      const session = await db.findAgentTracingSessionById(sessionId, projectId);
      expect(JSON.stringify(session)).not.toContain('SECRET');
      expect(session).toMatchObject({ sessionId, agentName: 'A', status: 'error' });
      const [event] = await db.listAgentTracingEvents(sessionId, projectId);
      expect(JSON.stringify(event)).not.toContain('SECRET');
      expect(event.sections).toEqual(SHELLS);
      expect(event.error).toEqual({ type: 'ToolTimeout' });
    }
  }

  it('the standard sweep keeps the held sessions and steps and clears their content', async () => {
    const db = getDb();
    expect(await withContent(db)).toEqual([2, 2]);

    const sweep = await run(db, { mode: { kind: 'policy' } });
    expect(sweep).toMatchObject({ deleted: 0, redacted: 4, errors: 0 });
    expect(sweep.items.filter((i) => i.action === 'delete' && i.collection === 'agent_tracing_sessions').map((i) => i.heldBy))
      .toEqual([TRACING_DAILY_ROLLUP]);
    expect([await count(db, 'agent_tracing_sessions'), await count(db, 'agent_tracing_events')]).toEqual([2, 2]);
    await expectContentGone(db);
  });

  it('a trace + content purge holds the delete and still clears the content', async () => {
    const db = getDb();

    const both = await run(db, { mode: { kind: 'olderThan', days: 1 }, classes: ['trace', 'content'] });
    expect(both).toMatchObject({ deleted: 0, redacted: 4, errors: 0 });
    expect(both.items.filter((i) => i.action === 'delete' && i.collection === 'agent_tracing_sessions').map((i) => i.heldBy))
      .toEqual([TRACING_DAILY_ROLLUP]);
    expect([await count(db, 'agent_tracing_sessions'), await count(db, 'agent_tracing_events')]).toEqual([2, 2]);
    await expectContentGone(db);
  });

  it('a content-only purge clears the content of sessions whose delete is held', async () => {
    const db = getDb();

    const contentOnly = await run(db, { mode: { kind: 'olderThan', days: 1 }, classes: ['content'] });
    expect(contentOnly).toMatchObject({ deleted: 0, redacted: 4, errors: 0 });
    expect(await count(db, 'agent_tracing_sessions')).toBe(2);
    await expectContentGone(db);
  });

  it('deletes no session or event the rollup does not hold, in a sweep or a trace purge, and deletes them once it does', async () => {
    const db = getDb();

    const sweep = await run(db, { mode: { kind: 'policy' } });
    const purge = await run(db, { mode: { kind: 'olderThan', days: 1 }, classes: ['trace'] });
    expect([sweep.deleted, sweep.errors, purge.deleted, purge.errors]).toEqual([0, 0, 0, 0]);
    expect([await count(db, 'agent_tracing_sessions'), await count(db, 'agent_tracing_events')]).toEqual([2, 2]);

    const covered = await run(db, { mode: { kind: 'policy' } }, later(1));
    expect(covered.errors).toBe(0);
    expect(covered.deleted).toBe(4);
    expect([await count(db, 'agent_tracing_sessions'), await count(db, 'agent_tracing_events')]).toEqual([0, 0]);
  });
});
