import { describe, expect, it } from 'vitest';
import {
  foldEntriesByUserAttribute,
  groupUsageDailyRows,
  MAX_BUCKET_TOP_USERS,
  toUtcDay,
  type UsageBreakdownEntry,
} from '@/lib/services/usage/usageBreakdown';

function entry(id: string, costUsd: number, overrides: Partial<UsageBreakdownEntry> = {}): UsageBreakdownEntry {
  return { id, requests: 1, errors: 0, inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd, ...overrides };
}

describe('foldEntriesByUserAttribute', () => {
  const attrs: Record<string, string | undefined> = { a: 'Sales', b: 'sales', c: 'Ops', d: undefined, e: '   ' };
  const fold = (entries: UsageBreakdownEntry[]) => foldEntriesByUserAttribute(entries, (id) => attrs[id]);

  it('buckets by the value, case-insensitively, counting people and summing every figure', () => {
    const { buckets, totals } = fold([entry('a', 5, { name: 'Ada' }), entry('b', 3), entry('c', 1)]);
    const sales = buckets.find((b) => b.bucket === 'value' && b.id === 'Sales');
    expect(sales).toMatchObject({ people: 2, requests: 2, totalTokens: 30, costUsd: 8 });
    expect(buckets.filter((b) => b.bucket === 'value')).toHaveLength(2);
    expect(totals.costUsd).toBe(9);
  });

  it('puts people without a value (or a deleted person) into unassigned and unattributed spend into no_user', () => {
    const { buckets } = fold([entry('d', 2), entry('e', 1), entry('gone', 4), entry('', 7)]);
    const unassigned = buckets.find((b) => b.bucket === 'unassigned');
    const noUser = buckets.find((b) => b.bucket === 'no_user');
    expect(unassigned).toMatchObject({ id: null, people: 3, costUsd: 7 });
    expect(noUser).toMatchObject({ id: null, people: 0, costUsd: 7, topUsers: [] });
  });

  it('sorts buckets by cost descending and the totals equal the sum of the buckets', () => {
    const { buckets, totals } = fold([entry('c', 1), entry('a', 5), entry('d', 3)]);
    expect(buckets.map((b) => b.costUsd)).toEqual([5, 3, 1]);
    expect(buckets.reduce((sum, b) => sum + b.costUsd, 0)).toBe(totals.costUsd);
  });

  it('keeps the costliest people of a bucket, at most the cap, by cost', () => {
    const many = Array.from({ length: MAX_BUCKET_TOP_USERS + 3 }, (_, i) => entry(`p${i}`, i + 1));
    const { buckets } = foldEntriesByUserAttribute(many, () => 'Sales');
    expect(buckets[0].people).toBe(MAX_BUCKET_TOP_USERS + 3);
    expect(buckets[0].topUsers).toHaveLength(MAX_BUCKET_TOP_USERS);
    expect(buckets[0].topUsers.map((u) => u.costUsd)).toEqual([8, 7, 6, 5, 4]);
  });

  it('returns nothing for no entries', () => {
    expect(fold([])).toMatchObject({ buckets: [], totals: { costUsd: 0, requests: 0 } });
  });
});

/** Minimal usage_daily row for the pure grouping function. */
function row(overrides: Partial<{
  userId: string;
  apiTokenId: string;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costUsd: number;
}> = {}) {
  return {
    userId: '',
    apiTokenId: '',
    requests: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    ...overrides,
  };
}

describe('toUtcDay', () => {
  it('formats as the UTC calendar day', () => {
    expect(toUtcDay(new Date('2026-07-15T23:59:59.999Z'))).toBe('2026-07-15');
    expect(toUtcDay(new Date('2026-07-15T00:00:00.000Z'))).toBe('2026-07-15');
  });
});

describe('groupUsageDailyRows', () => {
  it('groups daily rows per user and sums counters', () => {
    const { entries, totals } = groupUsageDailyRows(
      [
        row({ userId: 'u1', requests: 3, errors: 1, inputTokens: 100, outputTokens: 50, totalTokens: 150, costUsd: 0.5 }),
        row({ userId: 'u1', requests: 2, inputTokens: 40, outputTokens: 10, totalTokens: 50, costUsd: 0.25 }),
        row({ userId: 'u2', requests: 1, inputTokens: 10, outputTokens: 5, totalTokens: 15, costUsd: 2 }),
      ],
      'user',
    );

    expect(entries).toHaveLength(2);
    const u1 = entries.find((entry) => entry.id === 'u1')!;
    expect(u1).toMatchObject({
      requests: 5,
      errors: 1,
      inputTokens: 140,
      outputTokens: 60,
      totalTokens: 200,
      costUsd: 0.75,
    });
    expect(totals).toEqual({
      requests: 6,
      errors: 1,
      inputTokens: 150,
      outputTokens: 65,
      totalTokens: 215,
      costUsd: 2.75,
    });
  });

  it('sorts entries by cost descending', () => {
    const { entries } = groupUsageDailyRows(
      [
        row({ userId: 'cheap', requests: 100, costUsd: 0.01 }),
        row({ userId: 'mid', requests: 1, costUsd: 1 }),
        row({ userId: 'big', requests: 1, costUsd: 10 }),
      ],
      'user',
    );
    expect(entries.map((entry) => entry.id)).toEqual(['big', 'mid', 'cheap']);
  });

  it('collapses empty ids into a single unattributed entry', () => {
    const { entries } = groupUsageDailyRows(
      [
        row({ userId: '', requests: 2, costUsd: 0.2 }),
        row({ userId: '', requests: 3, costUsd: 0.3 }),
        row({ userId: 'u1', requests: 1, costUsd: 0.1 }),
      ],
      'user',
    );
    expect(entries).toHaveLength(2);
    const unattributed = entries.find((entry) => entry.id === '')!;
    expect(unattributed).toMatchObject({ requests: 5, costUsd: 0.5 });
    expect(unattributed.name).toBeUndefined();
  });

  it('returns zeroed totals and no entries for no rows', () => {
    const { entries, totals } = groupUsageDailyRows([], 'user');
    expect(entries).toEqual([]);
    expect(totals).toEqual({
      requests: 0,
      errors: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    });
  });
});
