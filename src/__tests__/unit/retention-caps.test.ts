/**
 * Retention caps (src/lib/retention/caps.ts): the class cap from the class maximum, RETENTION_<CLASS>_MAX_DAYS and the
 * plan; the floor beats a cap; the resolver clamps with the right source; saves are refused above a cap (presets are
 * clamped); a lower plan cap waits out its grace while a raise applies at once.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { reloadConfig } from '@/lib/core/config';
import { clampEntityDays, classCap, entityCapsOf, entityDaysAboveCap, reconcilePlanCaps } from '@/lib/retention/caps';
import { planWork } from '@/lib/retention/engine';
import {
  RetentionPolicyError,
  emptyPolicy,
  parsePolicyInput,
  resolveClasses,
  shortenedClasses,
} from '@/lib/retention/policy';

const DAY = 86_400_000;
const NOW = new Date('2026-11-15T12:00:00.000Z');
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY).toISOString();

function policyError(fn: () => unknown): RetentionPolicyError {
  try {
    fn();
  } catch (error) {
    if (error instanceof RetentionPolicyError) return error;
    throw error;
  }
  throw new Error('expected a RetentionPolicyError');
}

afterEach(() => {
  vi.unstubAllEnvs();
  reloadConfig();
});

describe('classCap', () => {
  it('is the class maximum, lowered by the deployment and then the plan, never below the floor', () => {
    expect(classCap('content')).toEqual({ days: 90, source: 'class' });
    expect(classCap('content', { content: 7 })).toEqual({ days: 7, source: 'plan' });
    // A plan cap above the class maximum changes nothing.
    expect(classCap('content', { content: 365 })).toEqual({ days: 90, source: 'class' });

    vi.stubEnv('RETENTION_CONTENT_MAX_DAYS', '20');
    vi.stubEnv('RETENTION_TELEMETRY_MAX_DAYS', '1000');
    reloadConfig();
    expect(classCap('content')).toEqual({ days: 20, source: 'operator' });
    expect(classCap('content', { content: 30 })).toEqual({ days: 20, source: 'operator' });
    expect(classCap('content', { content: 10 })).toEqual({ days: 10, source: 'plan' });
    // The deployment only lowers the class maximum.
    expect(classCap('telemetry')).toEqual({ days: 400, source: 'class' });
  });

  it('lets a floor beat a lower cap (audit, telemetry)', () => {
    expect(classCap('audit', { audit: 90 })).toEqual({ days: 365, source: 'floor' });
    expect(classCap('telemetry', { telemetry: 7 })).toEqual({ days: 30, source: 'floor' });
  });

  it('words an entity setting above the cap for the person who set it', () => {
    expect(entityDaysAboveCap('jobs', 30)).toBeNull();
    expect(entityDaysAboveCap('jobs', 400)).toBe('jobs data is kept at most 365 days');
    expect(entityDaysAboveCap('jobs', 120, { jobs: 90 })).toBe('your plan keeps jobs data up to 90 days');
    expect(entityDaysAboveCap('jobs', undefined, { jobs: 90 })).toBeNull();
  });

  it('never refuses a save that does not raise the stored entity setting', () => {
    // Stored 400 (before the cap): unchanged or lowered but still above the cap is saveable; the sweep cuts it.
    expect(entityDaysAboveCap('jobs', 400, null, 400)).toBeNull();
    expect(entityDaysAboveCap('jobs', 380, null, 400)).toBeNull();
    expect(entityDaysAboveCap('jobs', 401, null, 400)).toBe('jobs data is kept at most 365 days');
    // Raising a value that was within the cap to above it is refused.
    expect(entityDaysAboveCap('content', 120, { content: 30 }, 20)).toBe('your plan keeps content data up to 30 days');
  });

  it('gives the entity caps (every entity class, the plan applied) and cuts a setting to the cap in force', () => {
    expect(entityCapsOf()).toEqual({ content: 90, telemetry: 400, jobs: 365 });
    expect(entityCapsOf({ content: 7, trace: 30 })).toEqual({ content: 7, telemetry: 400, jobs: 365 });
    vi.stubEnv('RETENTION_TELEMETRY_MAX_DAYS', '180');
    reloadConfig();
    expect(entityCapsOf({ telemetry: 365 })).toEqual({ content: 90, telemetry: 180, jobs: 365 });

    expect(clampEntityDays(180, 90)).toBe(90);
    expect(clampEntityDays(30, 90)).toBe(30);
    expect(clampEntityDays(180, undefined)).toBe(180);
  });
});

describe('resolveClasses under caps', () => {
  it('clamps a chosen number to the cap and says which cap', () => {
    const policy = { ...emptyPolicy(), classes: { content: 60, trace: 120 }, projects: { p1: { content: 80 } } };
    const tenant = resolveClasses(policy, undefined, { content: 30, trace: 200 });
    expect(tenant.content).toEqual({ days: 30, source: 'plan-cap', minDays: 1, maxDays: 30, capSource: 'plan' });
    // A plan cap above the chosen number leaves it alone.
    expect(tenant.trace).toMatchObject({ days: 120, source: 'tenant', maxDays: 180, capSource: 'class' });
    expect(resolveClasses(policy, 'p1', { content: 30 }).content).toMatchObject({ days: 30, source: 'plan-cap' });

    vi.stubEnv('RETENTION_TRACE_MAX_DAYS', '60');
    reloadConfig();
    expect(resolveClasses(policy).trace).toMatchObject({ days: 60, source: 'operator-cap', maxDays: 60, capSource: 'operator' });
    // The floor beats a lower plan cap: a longer choice comes down to the floor, not to the cap.
    expect(resolveClasses({ ...emptyPolicy(), classes: { audit: 1000 } }, undefined, { audit: 30 }).audit)
      .toMatchObject({ days: 365, source: 'floor', maxDays: 365, capSource: 'floor' });
  });

  it('plans the sweep at the capped days', () => {
    const policy = { ...emptyPolicy(), classes: { content: 60 } };
    const content = (caps?: Record<string, number>) => planWork(policy, { mode: { kind: 'policy' }, now: NOW, planCaps: caps })
      .find((item) => item.targetId === 'model_usage_logs' && item.class === 'content')?.days;
    expect(content()).toBe(60);
    expect(content({ content: 14 })).toBe(14);
  });
});

describe('saving under caps', () => {
  it('refuses a number above the plan cap with the plan in the message, per field', () => {
    const error = policyError(() => parsePolicyInput({ classes: { content: 60 }, projects: { p1: { trace: 120 } } }, { content: 30, trace: 90 }));
    expect(error.details).toEqual([
      { message: 'your plan allows up to 30 days', field: 'classes.content' },
      { message: 'your plan allows up to 90 days', field: 'projects.p1.trace' },
    ]);
    expect(parsePolicyInput({ classes: { content: 30 } }, { content: 30 }).classes).toEqual({ content: 30 });
  });

  it('refuses a number above the deployment cap with the deployment in the message', () => {
    vi.stubEnv('RETENTION_CONTENT_MAX_DAYS', '20');
    reloadConfig();
    expect(policyError(() => parsePolicyInput({ classes: { content: 30 } })).details).toEqual([
      { message: 'this deployment allows up to 20 days', field: 'classes.content' },
    ]);
  });

  it('takes a preset within the caps', () => {
    const input = parsePolicyInput({ preset: 'eu-ai-act-high-risk' }, { results: 365, trace: 90 });
    expect(input.classes).toMatchObject({ results: 365, trace: 90, telemetry: 180 });
  });

  it('does not count a number a cap already holds down as shortened', () => {
    const current = { ...emptyPolicy(), classes: { content: 60 } };
    const next = { ...emptyPolicy(), classes: { content: 30 } };
    expect(shortenedClasses(current, next)).toEqual([{ class: 'content', from: 60, to: 30 }]);
    expect(shortenedClasses(current, next, { content: 30 })).toEqual([]);
  });
});

describe('reconcilePlanCaps (downgrade grace)', () => {
  it('holds a lower cap for the grace, then applies it; a raise applies at once', () => {
    // A plan that gains a cap is a lowering: it waits.
    const first = reconcilePlanCaps(null, { content: 30 }, NOW, 14);
    expect(first).toEqual({ caps: {}, pending: { content: { days: 30, effectiveAt: inDays(14) } } });

    // Still in the grace: unchanged, the same date.
    expect(reconcilePlanCaps(first, { content: 30 }, new Date(inDays(10)), 14)).toEqual(first);
    // A further cut during the grace keeps the date it was announced with.
    expect(reconcilePlanCaps(first, { content: 7 }, new Date(inDays(10)), 14).pending).toEqual({ content: { days: 7, effectiveAt: inDays(14) } });
    // Due: in force.
    const applied = reconcilePlanCaps(first, { content: 30 }, new Date(inDays(14)), 14);
    expect(applied).toEqual({ caps: { content: 30 }, pending: {} });

    // A downgrade from a cap in force keeps the old cap in force meanwhile.
    const down = reconcilePlanCaps(applied, { content: 7 }, NOW, 14);
    expect(down).toEqual({ caps: { content: 30 }, pending: { content: { days: 7, effectiveAt: inDays(14) } } });

    // An upgrade (or a cap the plan drops) applies at once and ends the grace.
    expect(reconcilePlanCaps(down, { content: 60 }, NOW, 14)).toEqual({ caps: { content: 60 }, pending: {} });
    expect(reconcilePlanCaps(down, {}, NOW, 14)).toEqual({ caps: {}, pending: {} });
  });

  it('applies a lower cap at once when the grace is 0', () => {
    expect(reconcilePlanCaps({ caps: { trace: 90 }, pending: {} }, { trace: 30 }, NOW, 0)).toEqual({ caps: { trace: 30 }, pending: {} });
  });

  it('a second downgrade seen after an expired grace waits a grace of its own (never the expired date)', () => {
    // Cap 90 in force, 60 due at noon; nothing reconciled since. A downgrade to 30 is first seen one second later.
    const noon = new Date('2026-11-20T12:00:00.000Z');
    const stored = { caps: { content: 90 }, pending: { content: { days: 60, effectiveAt: noon.toISOString() } } };
    const later = new Date(noon.getTime() + 1000);
    const next = reconcilePlanCaps(stored, { content: 30 }, later, 14);
    // The overdue 60 is in force; 30 waits 14 days from when it was seen.
    expect(next).toEqual({
      caps: { content: 60 },
      pending: { content: { days: 30, effectiveAt: new Date(later.getTime() + 14 * 86_400_000).toISOString() } },
    });
    // The same overdue cap seen again is simply in force.
    expect(reconcilePlanCaps(stored, { content: 60 }, later, 14)).toEqual({ caps: { content: 60 }, pending: {} });
    // An overdue cap with no cap in force before it (a first cap) is in force too, and a lower one seen later waits.
    const firstDue = { caps: {}, pending: { content: { days: 60, effectiveAt: noon.toISOString() } } };
    expect(reconcilePlanCaps(firstDue, { content: 30 }, later, 14).caps).toEqual({ content: 60 });
  });

  it('a further cut during a grace that is still running keeps that grace\'s date', () => {
    const due = new Date(NOW.getTime() + 5 * 86_400_000).toISOString();
    const stored = { caps: { content: 90 }, pending: { content: { days: 60, effectiveAt: due } } };
    expect(reconcilePlanCaps(stored, { content: 30 }, NOW, 14)).toEqual({ caps: { content: 90 }, pending: { content: { days: 30, effectiveAt: due } } });
  });
});
