/**
 * A tenant's retention plan caps (src/lib/retention/planCaps.ts): the license's caps, the caps in force kept in the
 * IAM document store (written only when they change, never on a read-only call), the grace on a downgrade, and the
 * stored caps standing when the plan cannot be resolved. On-prem has no plan caps. The caps over per-entity settings
 * (gateway and agent days) go through the same grace, the first one included.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reloadConfig } from '@/lib/core/config';
import type { DatabaseProvider } from '@/lib/database';

const h = vi.hoisted(() => ({
  active: true,
  limits: null as null | { retention?: Record<string, number> },
}));

vi.mock('@/lib/limits/mode', () => ({ planLimitsActive: () => h.active }));
vi.mock('@/lib/limits/tenantLimits', () => ({
  resolveTenantPlan: vi.fn(async (tenantId: string) => ({ tenantId, mode: h.active ? 'on' : 'off', limits: h.limits })),
}));

import { licensedPlanCaps, tenantPlanCaps } from '@/lib/retention/planCaps';

const DAY = 86_400_000;
const NOW = new Date('2026-11-15T12:00:00.000Z');
const at = (days: number) => new Date(NOW.getTime() + days * DAY);

function docStore() {
  const docs = new Map<string, Record<string, unknown>>();
  const db = {
    docs,
    iamDocGet: vi.fn(async (_c: string, id: string) => (docs.has(id) ? { id, data: docs.get(id)!, updatedAt: new Date() } : null)),
    iamDocPut: vi.fn(async (_c: string, id: string, data: Record<string, unknown>) => {
      docs.set(id, JSON.parse(JSON.stringify(data)));
      return { id, data, updatedAt: new Date() };
    }),
  };
  return db as unknown as DatabaseProvider & typeof db;
}

beforeEach(() => {
  h.active = true;
  h.limits = { retention: { content: 30, trace: 90 } };
});
afterEach(() => vi.clearAllMocks());

describe('licensedPlanCaps', () => {
  it('reads the plan\'s caps; none on-prem; null when the plan is unknown', async () => {
    expect(await licensedPlanCaps('t1')).toEqual({ content: 30, trace: 90 });
    h.limits = {};
    expect(await licensedPlanCaps('t1')).toEqual({});
    h.limits = null;
    expect(await licensedPlanCaps('t1')).toBeNull();
    h.active = false;
    expect(await licensedPlanCaps('t1')).toEqual({});
  });
});

describe('tenantPlanCaps', () => {
  const grace = (days: number) => ({ days, effectiveAt: at(14).toISOString() });

  it('holds new caps for the grace, saves the state once, and applies them when due', async () => {
    const db = docStore();
    const first = await tenantPlanCaps(db, 't1', { now: NOW });
    expect(first).toEqual({
      inForce: {},
      licensed: { content: 30, trace: 90 },
      pending: { content: grace(30), trace: grace(90) },
      // Per-entity settings had no cap at all: every entity class's cap (here the plan's content cap, the class
      // maxima for the rest) is coming, none is in force yet.
      entity: {
        inForce: {},
        licensed: { content: 30, telemetry: 400, jobs: 365 },
        pending: { content: grace(30), telemetry: grace(400), jobs: grace(365) },
      },
    });
    expect(db.iamDocPut).toHaveBeenCalledTimes(1);
    expect(db.iamDocPut).toHaveBeenCalledWith('retention_policies', 'plan-caps', expect.objectContaining({ caps: {}, updatedAt: NOW.toISOString() }));
    expect(db.docs.get('plan-caps')?.entity).toEqual({ caps: {}, pending: { content: grace(30), telemetry: grace(400), jobs: grace(365) } });

    // Nothing changed: no write.
    await tenantPlanCaps(db, 't1', { now: at(3) });
    expect(db.iamDocPut).toHaveBeenCalledTimes(1);

    const due = await tenantPlanCaps(db, 't1', { now: at(14) });
    expect(due.inForce).toEqual({ content: 30, trace: 90 });
    expect(due.pending).toEqual({});
    expect(due.entity).toMatchObject({ inForce: { content: 30, telemetry: 400, jobs: 365 }, pending: {} });

    // An upgrade is in force at once, for the policy and the entity settings alike.
    h.limits = { retention: { content: 60, trace: 90 } };
    const upgraded = await tenantPlanCaps(db, 't1', { now: at(15) });
    expect(upgraded.inForce).toEqual({ content: 60, trace: 90 });
    expect(upgraded.entity.inForce).toEqual({ content: 60, telemetry: 400, jobs: 365 });

    // A downgrade of a capped entity class waits again; the others stay.
    h.limits = { retention: { content: 7, trace: 90 } };
    const downgraded = await tenantPlanCaps(db, 't1', { now: at(16) });
    expect(downgraded.entity.inForce).toEqual({ content: 60, telemetry: 400, jobs: 365 });
    expect(downgraded.entity.pending).toEqual({ content: { days: 7, effectiveAt: at(30).toISOString() } });
  });

  it('does not write on a read-only call, and keeps the stored caps when the plan cannot be resolved', async () => {
    const db = docStore();
    db.docs.set('plan-caps', { caps: { content: 30 }, pending: {}, entity: { caps: { content: 30, telemetry: 400, jobs: 365 }, pending: {} } });

    h.limits = { retention: { content: 7 } };
    const preview = await tenantPlanCaps(db, 't1', { now: NOW, persist: false });
    expect(preview).toMatchObject({
      inForce: { content: 30 },
      licensed: { content: 7 },
      pending: { content: { days: 7 } },
      entity: { inForce: { content: 30, telemetry: 400, jobs: 365 }, pending: { content: { days: 7 } } },
    });
    expect(db.iamDocPut).not.toHaveBeenCalled();

    h.limits = null;
    expect(await tenantPlanCaps(db, 't1', { now: NOW })).toEqual({
      inForce: { content: 30 },
      licensed: { content: 30 },
      pending: {},
      entity: { inForce: { content: 30, telemetry: 400, jobs: 365 }, licensed: { content: 30, telemetry: 400, jobs: 365 }, pending: {} },
    });
    expect(db.iamDocPut).not.toHaveBeenCalled();
  });

  it('plan unknown and no entity caps stored yet: the class maxima still start their grace', async () => {
    h.limits = null;
    const db = docStore();
    const first = await tenantPlanCaps(db, 't1', { now: NOW });
    expect(first).toMatchObject({ inForce: {}, licensed: {}, pending: {} });
    expect(first.entity.pending).toEqual({ content: grace(90), telemetry: grace(400), jobs: grace(365) });
    expect(db.docs.get('plan-caps')).toMatchObject({ caps: {}, pending: {}, entity: { caps: {}, pending: { content: grace(90) } } });

    // Still unknown when the grace ends: what was coming comes into force (for the policy caps too).
    db.docs.set('plan-caps', { ...db.docs.get('plan-caps')!, caps: { trace: 90 }, pending: { trace: grace(30) } });
    const due = await tenantPlanCaps(db, 't1', { now: at(14) });
    expect(due).toMatchObject({ inForce: { trace: 30 }, pending: {} });
    expect(due.entity).toMatchObject({ inForce: { content: 90, telemetry: 400, jobs: 365 }, pending: {} });
  });

  it('on-prem: no plan caps and no class maxima; entity settings are bounded by the valid range only', async () => {
    h.active = false;
    const db = docStore();
    const first = await tenantPlanCaps(db, 't1', { now: NOW });
    expect(first).toMatchObject({ inForce: {}, licensed: {}, pending: {} });
    expect(first.entity).toEqual({
      inForce: {},
      licensed: { content: 3650, telemetry: 3650, jobs: 3650 },
      pending: { content: grace(3650), telemetry: grace(3650), jobs: grace(3650) },
    });
    expect(db.iamDocPut).toHaveBeenCalledTimes(1);
    expect((await tenantPlanCaps(db, 't1', { now: at(14) })).entity.inForce).toEqual({ content: 3650, telemetry: 3650, jobs: 3650 });
  });

  it('on-prem: an operator cap (RETENTION_<C>_MAX_DAYS) bounds entity settings through the grace', async () => {
    h.active = false;
    vi.stubEnv('RETENTION_CONTENT_MAX_DAYS', '120');
    reloadConfig();
    try {
      const db = docStore();
      expect((await tenantPlanCaps(db, 't1', { now: NOW })).entity.pending).toMatchObject({ content: grace(120) });
      expect((await tenantPlanCaps(db, 't1', { now: at(14) })).entity.inForce).toMatchObject({ content: 120, telemetry: 3650 });
    } finally {
      vi.unstubAllEnvs();
      reloadConfig();
    }
  });
});
