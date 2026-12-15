/**
 * The history line of a retention class (retention/historyLine.ts): where a report may start reading raw rows. It
 * follows the durations the sweeps delete by: the policy, within the plan caps in force or already due.
 */
import { describe, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';

vi.mock('@/lib/retention/scheduler', () => ({ getPurgeStatus: vi.fn(async () => null) }));

import { retentionHistoryLine } from '@/lib/retention/historyLine';
import { capsDeletingUnder } from '@/lib/retention/planCaps';

const NOW = new Date('2026-11-15T12:00:00.000Z');
const POLICY = { preset: 'custom', classes: { trace: 30 }, projects: { short: { trace: 10 } } };

function store(docs: Record<string, Record<string, unknown>>) {
  return {
    iamDocGet: vi.fn(async (_collection: string, id: string) => (docs[id] ? { id, data: docs[id], updatedAt: NOW } : null)),
    iamDocPut: vi.fn(),
    listAuditLogs: vi.fn(async () => []),
  } as unknown as DatabaseProvider;
}

const line = async (db: DatabaseProvider, projectId?: string) =>
  (await retentionHistoryLine(db, 'tenant_t', 'trace', projectId, NOW)).toISOString();

describe('retentionHistoryLine', () => {
  it('is the first midnight at least 6 h after now − the shortest trace days of the scope', async () => {
    const db = store({ tenant: POLICY });
    // 30 days: cut-off 10-16 12:00, + 6 h, next midnight.
    expect(await line(db, 'other')).toBe('2026-10-17T00:00:00.000Z');
    // Tenant-wide: the shortest project's 10 days, cut-off 11-05 12:00.
    expect(await line(db)).toBe('2026-11-06T00:00:00.000Z');
    expect(await line(db, 'short')).toBe('2026-11-06T00:00:00.000Z');
  });

  it('follows a lower plan cap in force, and a pending one already due: the sweeps delete under them', async () => {
    const inForce = store({ tenant: POLICY, 'plan-caps': { caps: { trace: 14 }, pending: {} } });
    // 14 days: cut-off 11-01 12:00.
    expect(await line(inForce, 'other')).toBe('2026-11-02T00:00:00.000Z');
    const due = store({
      tenant: POLICY,
      'plan-caps': { caps: {}, pending: { trace: { days: 14, effectiveAt: '2026-11-15T00:00:00.000Z' } } },
    });
    expect(await line(due, 'other')).toBe('2026-11-02T00:00:00.000Z');
    // A cap still in its grace deletes nothing yet.
    const grace = store({
      tenant: POLICY,
      'plan-caps': { caps: {}, pending: { trace: { days: 14, effectiveAt: '2026-11-20T00:00:00.000Z' } } },
    });
    expect(await line(grace, 'other')).toBe('2026-10-17T00:00:00.000Z');
  });

  it('never moves back behind how far the class was already deleted (a raised duration, a removed override)', async () => {
    // The sweeps deleted to 11-05 12:00 for `short` (its old 10 days) and to 10-26 12:00 for the rest (old 20 days).
    const marks = {
      'deleted-through': {
        classes: {
          trace: {
            rest: [{ before: '2026-10-26T12:00:00.000Z', except: ['short'] }],
            projects: { short: '2026-11-05T12:00:00.000Z' },
          },
        },
      },
    };
    const db = store({ tenant: POLICY, ...marks });
    expect(await line(db, 'other')).toBe('2026-10-27T00:00:00.000Z');
    expect(await line(db, 'short')).toBe('2026-11-06T00:00:00.000Z');
    expect(await line(db)).toBe('2026-11-06T00:00:00.000Z');
    // A mark behind the policy cut-off changes nothing.
    const behind = store({ tenant: POLICY, 'deleted-through': { classes: { trace: { all: '2026-09-01T00:00:00.000Z' } } } });
    expect(await line(behind, 'other')).toBe('2026-10-17T00:00:00.000Z');
  });
});

describe('capsDeletingUnder', () => {
  it('is the caps in force, lowered by the pending caps already due, and none when nothing is stored', async () => {
    const db = store({
      'plan-caps': {
        caps: { trace: 30, content: 14 },
        pending: {
          trace: { days: 14, effectiveAt: '2026-11-15T12:00:00.000Z' },
          content: { days: 7, effectiveAt: '2026-11-15T12:00:00.001Z' },
          telemetry: { days: 30, effectiveAt: '2026-11-01T00:00:00.000Z' },
        },
        entity: { caps: { telemetry: 400 }, pending: { content: { days: 90, effectiveAt: '2026-11-01T00:00:00.000Z' } } },
      },
    });
    expect(await capsDeletingUnder(db, NOW)).toEqual({ trace: 14, content: 14, telemetry: 30 });
    // The caps over per-entity settings are kept apart, with their own grace.
    expect(await capsDeletingUnder(db, NOW, 'entity')).toEqual({ telemetry: 400, content: 90 });
    expect(await capsDeletingUnder(store({}), NOW)).toEqual({});
    expect(await capsDeletingUnder(store({}), NOW, 'entity')).toEqual({});
  });
});
