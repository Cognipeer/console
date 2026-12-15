/**
 * The `conversations` class (kept until the user deletes it unless a policy sets days) and the targets that delete
 * through their service (`remove`): policy parsing, the shortening rule, planning and the engine's batch loop.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { reloadConfig } from '@/lib/core/config';
import type { DatabaseProvider } from '@/lib/database';
import { UNTIL_DELETED } from '@/lib/retention/classes';
import { planWork, runWork, type RetentionWorkItem } from '@/lib/retention/engine';
import { RetentionPolicyError, emptyPolicy, parsePolicyInput, resolveClasses, savePolicy } from '@/lib/retention/policy';
import type { RetentionRemover } from '@/lib/retention/targets';

const NOW = new Date('2026-11-15T10:00:00.000Z');

afterEach(() => {
  vi.unstubAllEnvs();
  reloadConfig();
});

function docStore() {
  const docs = new Map<string, Record<string, unknown>>();
  return {
    iamDocGet: vi.fn(async (_c: string, id: string) => (docs.has(id) ? { id, data: docs.get(id)!, updatedAt: new Date() } : null)),
    iamDocPut: vi.fn(async (_c: string, id: string, data: Record<string, unknown>) => {
      docs.set(id, JSON.parse(JSON.stringify(data)));
      return { id, data, updatedAt: new Date() };
    }),
  } as unknown as DatabaseProvider;
}

describe('policy', () => {
  it('defaults to "until the user deletes it"', () => {
    expect(resolveClasses(emptyPolicy()).conversations).toMatchObject({ days: UNTIL_DELETED, source: 'default' });
  });

  it('accepts 0 (until deleted) and a number of days for conversations, never 0 for a log class', () => {
    expect(parsePolicyInput({ classes: { conversations: 0 } }).classes.conversations).toBe(0);
    expect(parsePolicyInput({ classes: { conversations: 30 }, projects: { p1: { conversations: 0 } } }).projects.p1.conversations).toBe(0);
    expect(() => parsePolicyInput({ classes: { trace: 0 } })).toThrow(RetentionPolicyError);
    expect(() => parsePolicyInput({ classes: { conversations: -1 } })).toThrow(RetentionPolicyError);
  });

  it('a deployment may set a default duration; 0 or unset keeps conversations until deleted', () => {
    vi.stubEnv('RETENTION_CONVERSATIONS_DAYS', '180');
    reloadConfig();
    expect(resolveClasses(emptyPolicy()).conversations).toMatchObject({ days: 180, source: 'deployment' });
    // A tenant can still keep its history until deleted.
    expect(resolveClasses(parsePolicyInput({ classes: { conversations: 0 } })).conversations).toMatchObject({ days: UNTIL_DELETED, source: 'tenant' });

    vi.stubEnv('RETENTION_CONVERSATIONS_DAYS', '0');
    reloadConfig();
    expect(resolveClasses(emptyPolicy()).conversations).toMatchObject({ days: UNTIL_DELETED, source: 'default' });
  });

  it('"until deleted" holds only under the class\'s own cap: a plan or deployment cap bounds it, and a save under one refuses 0', () => {
    const plan = { conversations: 365 };
    expect(resolveClasses(emptyPolicy(), undefined, plan).conversations).toMatchObject({ days: 365, source: 'plan-cap', capSource: 'plan' });
    expect(resolveClasses(parsePolicyInput({ classes: { conversations: 0 } }), undefined, plan).conversations)
      .toMatchObject({ days: 365, source: 'plan-cap' });
    expect(() => parsePolicyInput({ classes: { conversations: 0 } }, plan)).toThrow(/your plan allows up to 365 days/);
    expect(() => parsePolicyInput({ classes: {}, projects: { p1: { conversations: 0 } } }, plan)).toThrow(RetentionPolicyError);
    expect(parsePolicyInput({ classes: { conversations: 200 } }, plan).classes.conversations).toBe(200);
    // The sweep plans the delete at the cap.
    const [planned] = planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW, planCaps: plan })
      .filter((i) => i.targetId === 'agent_conversations');
    expect(planned.filter.before).toEqual(new Date(NOW.getTime() - 365 * 86_400_000));

    vi.stubEnv('RETENTION_CONVERSATIONS_MAX_DAYS', '90');
    reloadConfig();
    expect(resolveClasses(emptyPolicy()).conversations).toMatchObject({ days: 90, source: 'operator-cap', capSource: 'operator' });
    expect(() => parsePolicyInput({ classes: { conversations: 0 } })).toThrow(/this deployment allows up to 90 days/);
  });

  it('a cap set at the class ceiling (3650 days) still bounds "until deleted"; without a set cap it holds', () => {
    // No cap set: "until deleted" stays, under the class ceiling.
    expect(resolveClasses(emptyPolicy()).conversations).toMatchObject({ days: UNTIL_DELETED, capSource: 'class' });
    expect(parsePolicyInput({ classes: { conversations: 0 } }).classes.conversations).toBe(UNTIL_DELETED);

    // A plan cap equal to the ceiling.
    const plan = { conversations: 3650 };
    expect(resolveClasses(emptyPolicy(), undefined, plan).conversations).toMatchObject({ days: 3650, source: 'plan-cap', capSource: 'plan' });
    expect(() => parsePolicyInput({ classes: { conversations: 0 } }, plan)).toThrow(/your plan allows up to 3650 days/);

    // A deployment cap equal to the ceiling; it still wins a tie with the plan's.
    vi.stubEnv('RETENTION_CONVERSATIONS_MAX_DAYS', '3650');
    reloadConfig();
    expect(resolveClasses(emptyPolicy()).conversations).toMatchObject({ days: 3650, source: 'operator-cap', capSource: 'operator' });
    expect(resolveClasses(emptyPolicy(), undefined, plan).conversations).toMatchObject({ days: 3650, capSource: 'operator' });
    expect(() => parsePolicyInput({ classes: { conversations: 0 } })).toThrow(/this deployment allows up to 3650 days/);
  });

  it('going from "until deleted" to a number of days is a shortening; the reverse applies at once', async () => {
    const db = docStore();
    const shortened = await savePolicy(db, { preset: 'custom', classes: { conversations: 365 }, projects: {} }, null, NOW);
    // Still kept until deleted until the delay passes.
    expect(shortened.classes.conversations).toBe(UNTIL_DELETED);
    expect(shortened.pending?.classes).toEqual({ conversations: 365 });

    const later = new Date(NOW.getTime() + 25 * 3_600_000);
    const lengthened = await savePolicy(db, { preset: 'custom', classes: { conversations: 0 }, projects: {} }, null, later);
    expect(lengthened.pending).toBeNull();
    expect(lengthened.classes.conversations).toBe(0);
  });
});

describe('planWork', () => {
  const conversationItems = (items: RetentionWorkItem[]) => items.filter((i) => i.targetId === 'agent_conversations');

  it('plans no conversation delete by default, and always the expired-memory delete', () => {
    const items = planWork(emptyPolicy(), { mode: { kind: 'policy' }, now: NOW });
    expect(conversationItems(items)).toEqual([]);
    const memory = items.filter((i) => i.targetId === 'memory_items');
    expect(memory).toHaveLength(1);
    expect(memory[0]).toMatchObject({ action: 'delete', class: 'conversations', days: 0 });
    expect(memory[0].filter).toMatchObject({ timeField: 'expiresAt', before: NOW });
    expect(memory[0].remove).toBeDefined();
  });

  it('a duration plans a delete through the conversation service that skips running turns', () => {
    const items = conversationItems(planWork(parsePolicyInput({ classes: { conversations: 30 } }), { mode: { kind: 'policy' }, now: NOW }));
    expect(items).toHaveLength(1);
    expect(items[0].remove).toBeDefined();
    expect(items[0].cascade).toBeUndefined();
    expect(items[0].filter.timeField).toBe('updatedAt');
    expect(items[0].filter.before).toEqual(new Date(NOW.getTime() - 30 * 86_400_000));
    expect(items[0].filter.where).toEqual([{ field: 'runtimeStatus', notIn: ['running'] }]);
  });

  it('a project kept until deleted is left out of a tenant-wide duration', () => {
    const policy = parsePolicyInput({ classes: { conversations: 30 }, projects: { p1: { conversations: 0 } } });
    const items = conversationItems(planWork(policy, { mode: { kind: 'policy' }, now: NOW }));
    expect(items).toHaveLength(1);
    expect(items[0].filter.projectNotIn).toEqual(['p1']);
  });

  it('an "older than" purge reaches conversations only when it names the class', () => {
    expect(conversationItems(planWork(emptyPolicy(), { mode: { kind: 'olderThan', days: 30 }, now: NOW }))).toEqual([]);
    const named = planWork(emptyPolicy(), { mode: { kind: 'olderThan', days: 30 }, now: NOW, classes: ['conversations'] });
    expect(conversationItems(named)).toHaveLength(1);
    // The memory TTL is a fixed duration: never purged by hand.
    expect(named.some((i) => i.targetId === 'memory_items')).toBe(false);
  });
});

describe('runWork with a service remover', () => {
  function item(remove: RetentionWorkItem['remove']): RetentionWorkItem {
    const [planned] = planWork(parsePolicyInput({ classes: { conversations: 30 } }), { mode: { kind: 'policy' }, now: NOW })
      .filter((i) => i.targetId === 'agent_conversations');
    return { ...planned, remove };
  }

  function fakeDb(pages: string[][]) {
    return {
      retentionSelectValues: vi.fn(async () => pages.shift() ?? []),
      retentionCount: vi.fn(async () => 7),
      retentionDeleteBatch: vi.fn(),
      retentionDeleteWhereIn: vi.fn(),
      iamDocGet: vi.fn(async () => null),
      iamDocPut: vi.fn(async () => undefined),
    } as unknown as DatabaseProvider &Record<string, ReturnType<typeof vi.fn>>;
  }

  const options = { dryRun: false, batchSize: 2, deadline: Date.now() + 60_000 };
  const tenant = { tenantDbName: 'tenant_x', tenantId: 't1' };

  it('selects ids page by page and hands them to the service, never deleting rows itself', async () => {
    const remover = { remove: vi.fn<RetentionRemover['remove']>(async (ids) => ({ deleted: ids.length, cascaded: ids.length * 2 })) };
    const db = fakeDb([['a', 'b'], ['c']]);
    const result = await runWork(db, [item(remover)], { ...options, tenant });

    expect(db.retentionSelectValues).toHaveBeenCalledWith('agent_conversations', expect.anything(), '_id', 2);
    expect(remover.remove.mock.calls.map((c) => c[0])).toEqual([['a', 'b'], ['c']]);
    // With the filter that selected them: the service deletes a row only while it still matches it.
    expect(remover.remove.mock.calls[0][1]).toMatchObject({ ...tenant, filter: vi.mocked(db.retentionSelectValues).mock.calls[0][1] });
    expect(db.retentionDeleteBatch).not.toHaveBeenCalled();
    expect(db.retentionDeleteWhereIn).not.toHaveBeenCalled();
    expect(result.items[0]).toMatchObject({ affected: 3, cascaded: 6 });
    expect(result.deleted).toBe(9);
  });

  it('stops when a full batch deletes nothing rather than selecting it again', async () => {
    const remover = { remove: vi.fn(async () => ({ deleted: 0, cascaded: 0 })) };
    const db = fakeDb([['a', 'b'], ['a', 'b']]);
    await runWork(db, [item(remover)], { ...options, tenant });
    expect(remover.remove).toHaveBeenCalledTimes(1);
  });

  it('fails the item without the tenant, and a dry run only counts', async () => {
    const remover = { remove: vi.fn() };
    const failed = await runWork(fakeDb([['a']]), [item(remover)], options);
    expect(failed.items[0].error).toMatch(/needs the tenant/);
    expect(remover.remove).not.toHaveBeenCalled();

    const db = fakeDb([['a']]);
    const dry = await runWork(db, [item(remover)], { ...options, dryRun: true, tenant });
    expect(dry.items[0].affected).toBe(7);
    expect(db.retentionSelectValues).not.toHaveBeenCalled();
    expect(remover.remove).not.toHaveBeenCalled();
  });
});
