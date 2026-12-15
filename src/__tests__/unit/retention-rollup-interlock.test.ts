/**
 * Rollups outlive the raw rows they summarize.
 *
 *   - The trace class never deletes a session (nor, by cascade, its events) that
 *     the daily tracing rollup does not hold yet: the delete's cut-off moves back
 *     to the rollup's coverage, or deletes nothing while there is none. Only row
 *     deletes wait; redaction phases keep their own cut-off.
 *   - Coverage is read through the registry: an unknown rollup, a null answer, a
 *     bad date or a failing read all count as "covers nothing".
 *   - usage_daily (the usage class, written live by every usage writer) is never
 *     kept for less time than the raw classes that feed it, whatever a tenant or
 *     a manual purge asks.
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { DatabaseProvider } from '@/lib/database';
import { RETENTION_CLASSES } from '@/lib/retention/classes';
import { planWork, planWorkForTenant, type RetentionWorkItem } from '@/lib/retention/engine';
import { emptyPolicy, resolveClasses } from '@/lib/retention/policy';
import { registerRollupCoverage, resetRollupCoverageForTests, resolveRollupCoverage } from '@/lib/retention/rollupCoverage';
import { TRACING_DAILY_ROLLUP, getRetentionTargets } from '@/lib/retention/targets';

const DAY = 86_400_000;
const NOW = new Date('2026-10-23T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const db = {} as DatabaseProvider;

const item = (items: RetentionWorkItem[], targetId: string, action: 'delete' | 'redact') =>
  items.find((i) => i.targetId === targetId && i.action === action);

afterEach(() => resetRollupCoverageForTests());

describe('rollup interlock (plan)', () => {
  it('names the daily tracing rollup on the trace sessions target only', () => {
    const rolled = getRetentionTargets().filter((t) => t.rolledUpInto);
    expect(rolled.map((t) => [t.id, t.rolledUpInto])).toEqual([['agent_tracing_sessions', TRACING_DAILY_ROLLUP]]);
  });

  it('holds the whole session delete while the rollup covers nothing', () => {
    const items = planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW });
    const sessions = item(items, 'agent_tracing_sessions', 'delete');
    expect(sessions?.heldBy).toBe(TRACING_DAILY_ROLLUP);
    expect(sessions?.filter.before.getTime()).toBe(0);
    expect(sessions?.cascade?.children.map((c) => c.collection)).toEqual(['agent_tracing_events']);

    // Targets without a rollup are not touched by the interlock.
    expect(item(items, 'agent_tracing_threads', 'delete')?.filter.before).toEqual(ago(30));
    expect(item(items, 'model_usage_logs', 'delete')?.filter.before).toEqual(ago(90));
    expect(item(items, 'model_usage_logs', 'delete')?.heldBy).toBeUndefined();
  });

  it('deletes up to the coverage when it is behind the cut-off, and up to the cut-off when it is ahead', () => {
    const behind = planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW, rollupCoverage: { [TRACING_DAILY_ROLLUP]: ago(45) } });
    expect(item(behind, 'agent_tracing_sessions', 'delete')).toMatchObject({ heldBy: TRACING_DAILY_ROLLUP, filter: { before: ago(45) } });

    const ahead = planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW, rollupCoverage: { [TRACING_DAILY_ROLLUP]: ago(1) } });
    const sessions = item(ahead, 'agent_tracing_sessions', 'delete');
    expect(sessions?.filter.before).toEqual(ago(30));
    expect(sessions?.heldBy).toBeUndefined();
  });

  it('holds a manual purge too, for every project scope', () => {
    const all = planWork(emptyPolicy(), { mode: { kind: 'olderThan', days: 1 }, classes: ['trace'], now: NOW });
    expect(item(all, 'agent_tracing_sessions', 'delete')).toMatchObject({ heldBy: TRACING_DAILY_ROLLUP, filter: { before: new Date(0) } });

    const policy = { ...emptyPolicy(), projects: { p1: { trace: 7 } } };
    const scoped = planWork(policy, { mode: { kind: 'policy' }, now: NOW });
    const deletes = scoped.filter((i) => i.targetId === 'agent_tracing_sessions' && i.action === 'delete');
    expect(deletes).toHaveLength(2);
    expect(deletes.every((i) => i.heldBy === TRACING_DAILY_ROLLUP && i.filter.before.getTime() === 0)).toBe(true);
  });

  it('planWorkForTenant reads the coverage through the registry', async () => {
    registerRollupCoverage(TRACING_DAILY_ROLLUP, async () => ago(40));
    const items = await planWorkForTenant(db, emptyPolicy(), { mode: { kind: 'policy' }, now: NOW });
    expect(item(items, 'agent_tracing_sessions', 'delete')?.filter.before).toEqual(ago(40));
  });
});

describe('rollup coverage registry', () => {
  it('covers nothing for an unknown rollup, a null answer, a bad date or a failing read', async () => {
    registerRollupCoverage('nulls', async () => null);
    registerRollupCoverage('bad-date', async () => new Date('not a date'));
    registerRollupCoverage('fails', async () => { throw new Error('db down'); });
    registerRollupCoverage('ok', async () => ago(3));

    const coverage = await resolveRollupCoverage(db, ['unknown', 'nulls', 'bad-date', 'fails', 'ok', 'ok']);

    expect(coverage).toEqual({ unknown: null, nulls: null, 'bad-date': null, fails: null, ok: ago(3) });
  });

  it('keeps the first registration of a rollup', async () => {
    registerRollupCoverage('r', async () => ago(3));
    registerRollupCoverage('r', async () => ago(1));
    expect(await resolveRollupCoverage(db, ['r'])).toEqual({ r: ago(3) });
  });
});

describe('usage_daily outlives the raw rows it summarizes', () => {
  // Classes whose targets' rows are summarized into usage_daily by their writers (model, MCP, tool, guardrail,
  // vector and search logs: telemetry; agent trace sessions: trace).
  const RAW = ['telemetry', 'trace'] as const;

  it('the shortest usage duration a tenant may choose is at least the longest raw one', () => {
    for (const id of RAW) {
      expect(RETENTION_CLASSES.usage.minDays, id).toBeGreaterThanOrEqual(RETENTION_CLASSES[id].maxDays);
    }
  });

  it('a policy asking for less is clamped, and a raw class asking for more is clamped too', () => {
    const resolved = resolveClasses({ ...emptyPolicy(), classes: { usage: 1, telemetry: 5000, trace: 5000 } });
    for (const id of RAW) expect(resolved.usage.days).toBeGreaterThanOrEqual(resolved[id].days);
  });

  it('a manual purge never takes usage_daily below the usage minimum', () => {
    const items = planWork(emptyPolicy(), { mode: { kind: 'olderThan', days: 1 }, classes: ['usage'], now: NOW });
    expect(item(items, 'usage_daily', 'delete')?.filter.before).toEqual(ago(RETENTION_CLASSES.usage.minDays));
  });
});
