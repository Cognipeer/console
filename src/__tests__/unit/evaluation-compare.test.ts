/**
 * Unit tests — evaluation run comparison. Verifies per-item pass/fail
 * transitions (regressed/fixed), score deltas, and aggregate deltas.
 */

import { describe, it, expect } from 'vitest';
import { assertRunsComparable, compareEvaluationRuns } from '@/lib/services/evaluation/compare';
import { EvaluationConflictError } from '@/lib/services/evaluation/errors';
import type { IEvaluationRun, IEvaluationRunItem } from '@/lib/database';

function item(itemId: string, passed: boolean, score: number): IEvaluationRunItem {
  return { itemId, scores: [], score, passed };
}

function run(items: IEvaluationRunItem[], id: string): IEvaluationRun {
  const completed = items.length;
  const passed = items.filter((i) => i.passed).length;
  return {
    _id: id,
    tenantId: 't1',
    suiteKey: 's1',
    targetKey: 'tg1',
    datasetKey: 'd1',
    status: 'completed',
    mode: 'async',
    progress: { total: completed, completed, failed: 0 },
    aggregate: {
      total: completed,
      completed,
      failed: 0,
      passed,
      passRate: passed / completed,
      avgScore: items.reduce((s, i) => s + i.score, 0) / completed,
      avgLatencyMs: null,
    },
    items,
    createdBy: 'u1',
  };
}

describe('compareEvaluationRuns', () => {
  it('classifies regressed and fixed items and computes score deltas', () => {
    const baseline = run([item('a', true, 1), item('b', false, 0.2), item('c', true, 0.9)], 'base');
    const current = run([item('a', false, 0.3), item('b', true, 0.8), item('c', true, 0.9)], 'cur');
    const cmp = compareEvaluationRuns(baseline, current);
    expect(cmp.summary.regressed).toBe(1);
    expect(cmp.summary.fixed).toBe(1);
    expect(cmp.summary.unchanged).toBe(1);
    const regressed = cmp.changes.find((c) => c.itemId === 'a');
    expect(regressed?.status).toBe('regressed');
    expect(regressed?.scoreDelta).toBeCloseTo(-0.7, 5);
    // pass rate unchanged (2/3 each)
    expect(cmp.deltas.passRate).toBeCloseTo(0, 5);
  });

  it('marks items that errored or were skipped in either run as not_comparable', () => {
    const baseline = run([item('a', true, 1), item('b', true, 1), item('c', true, 1), item('d', true, 1)], 'base');
    const current = run([
      { ...item('a', false, 0), error: 'Scoring failed — llm-judge: boom' },
      { ...item('b', false, 0), skipped: true },
      item('c', false, 0),
      item('d', true, 1),
    ], 'cur');
    baseline.items[3] = { ...item('d', false, 0), error: 'target failed' };
    const cmp = compareEvaluationRuns(baseline, current);
    expect(cmp.summary.not_comparable).toBe(3);
    expect(cmp.summary.regressed).toBe(1);
    expect(cmp.summary.fixed).toBe(0);
    expect(cmp.changes.find((c) => c.itemId === 'a')?.status).toBe('not_comparable');
    expect(cmp.changes.find((c) => c.itemId === 'd')?.status).toBe('not_comparable');
    // regressed sorts before not_comparable
    expect(cmp.changes[0].itemId).toBe('c');
  });

  it('detects added and removed items', () => {
    const baseline = run([item('a', true, 1)], 'base');
    const current = run([item('a', true, 1), item('b', false, 0)], 'cur');
    const cmp = compareEvaluationRuns(baseline, current);
    expect(cmp.summary.added).toBe(1);
    expect(cmp.summary.unchanged).toBe(1);
    expect(cmp.deltas.passRate).toBeCloseTo(0.5 - 1, 5);
  });
});

describe('assertRunsComparable', () => {
  it('accepts two completed runs of the same dataset', () => {
    expect(() => assertRunsComparable(run([], 'base'), run([], 'cur'))).not.toThrow();
  });

  it.each([
    ['run', 'running', 'The run is running; only completed runs can be compared'],
    ['baseline', 'pending', 'The baseline run is pending; only completed runs can be compared'],
  ] as const)('refuses an unfinished %s with a conflict', (which, status, message) => {
    const baseline = run([], 'base');
    const current = run([], 'cur');
    (which === 'run' ? current : baseline).status = status;
    const error = (() => {
      try {
        assertRunsComparable(baseline, current);
      } catch (e) {
        return e;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(EvaluationConflictError);
    expect((error as Error).message).toBe(message);
  });

  it('refuses runs of different datasets with a conflict', () => {
    const current = { ...run([], 'cur'), datasetKey: 'd2' };
    expect(() => assertRunsComparable(run([], 'base'), current)).toThrow(
      new EvaluationConflictError('The runs used different datasets ("d1" and "d2") and cannot be compared'),
    );
  });
});
