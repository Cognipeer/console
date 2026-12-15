/**
 * Retention caps by deployment, on every database provider (SQLite, MongoDB, PostgreSQL): the policy and the caps in
 * force are stored in the provider's IAM document store, so a cap must come back the same everywhere.
 * - On-prem no class maximum applies: a tenant may keep any class up to the top of the valid range (3650 days);
 *   only the class floors and an optional operator cap (RETENTION_<C>_MAX_DAYS) bound it.
 * - A hosted (SaaS) deployment keeps the class maximum and the plan cap.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ hosted: false, retention: {} as Record<string, number> }));

vi.mock('@/lib/limits/mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/limits/mode')>()),
  planLimitsActive: () => h.hosted,
}));
vi.mock('@/lib/limits/tenantLimits', () => ({
  resolveTenantPlan: async (tenantId: string) => ({ tenantId, mode: h.hosted ? 'on' : 'off', limits: { retention: h.retention } }),
}));

import { reloadConfig } from '@/lib/core/config';
import { entityDaysAboveCap } from '@/lib/retention/caps';
import { tenantPlanCaps } from '@/lib/retention/planCaps';
import { RetentionPolicyError, loadPolicy, parsePolicyInput, resolveClasses, savePolicy } from '@/lib/retention/policy';
import { describeForEachProvider } from './db-parity.helper';

const DAY = 86_400_000;
const NOW = new Date('2026-11-15T12:00:00.000Z');

function refusal(fn: () => unknown): { field?: string; message: string } | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof RetentionPolicyError) return err.details[0];
    throw err;
  }
  return undefined;
}

describeForEachProvider('Retention caps: on-prem vs hosted', (getDb) => {
  let tenantId: string;

  beforeEach(async () => {
    h.hosted = false;
    h.retention = {};
    const slug = `rcap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Acme', slug, dbName: `tenant_${slug}`, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(`tenant_${slug}`);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    reloadConfig();
  });

  /** Caps from the provider's store, then a policy saved and read back through it. */
  async function saveAndResolve(classes: Record<string, number>) {
    const db = getDb();
    const caps = await tenantPlanCaps(db, tenantId, { now: NOW });
    await savePolicy(db, parsePolicyInput({ preset: 'custom', classes }, caps.licensed), 'a@x', NOW);
    return resolveClasses(await loadPolicy(db, NOW), undefined, (await tenantPlanCaps(db, tenantId, { now: NOW })).inForce);
  }

  it('on-prem: any class up to 3650 days; the class floors still apply', async () => {
    const resolved = await saveAndResolve({ content: 365, trace: 1000, telemetry: 3650 });
    expect(resolved.content).toMatchObject({ days: 365, source: 'tenant', maxDays: 3650, capSource: 'class' });
    expect(resolved.trace).toMatchObject({ days: 1000, source: 'tenant' });
    expect(resolved.telemetry).toMatchObject({ days: 3650, source: 'tenant' });

    expect(refusal(() => parsePolicyInput({ classes: { content: 3651 } }))).toMatchObject({ field: 'classes.content' });
    expect(refusal(() => parsePolicyInput({ classes: { telemetry: 10 } }))?.message).toBe('must be between 30 and 3650 days');
    expect(refusal(() => parsePolicyInput({ classes: { audit: 100 } }))?.message).toBe('must be between 365 and 3650 days');
    // A gateway may keep content 180 days, and is never cut below the range.
    expect(entityDaysAboveCap('content', 180)).toBeNull();
    expect(entityDaysAboveCap('content', 3651)).toMatch(/at most 3650 days/);
  });

  it('on-prem: an operator cap bounds policies at once and entity settings after the grace', async () => {
    vi.stubEnv('RETENTION_CONTENT_MAX_DAYS', '120');
    reloadConfig();
    expect(refusal(() => parsePolicyInput({ classes: { content: 365 } }))?.message).toBe('this deployment allows up to 120 days');
    expect((await saveAndResolve({ content: 120 })).content).toMatchObject({ days: 120, maxDays: 120, capSource: 'operator' });

    const db = getDb();
    expect((await tenantPlanCaps(db, tenantId, { now: NOW })).entity).toMatchObject({ inForce: {}, pending: { content: { days: 120 } } });
    const later = await tenantPlanCaps(db, tenantId, { now: new Date(NOW.getTime() + 15 * DAY) });
    expect(later.entity.inForce).toEqual({ content: 120, telemetry: 3650, jobs: 3650 });
  });

  it('hosted: the class maximum and the plan cap still apply', async () => {
    h.hosted = true;
    expect(refusal(() => parsePolicyInput({ classes: { content: 365 } }))?.message).toBe('must be between 1 and 90 days');
    expect((await saveAndResolve({ content: 90, trace: 180 })).content).toMatchObject({ days: 90, maxDays: 90, capSource: 'class' });
    expect(entityDaysAboveCap('content', 180)).toMatch(/at most 90 days/);

    h.retention = { content: 30 };
    const db = getDb();
    const caps = await tenantPlanCaps(db, tenantId, { now: NOW });
    expect(caps.licensed).toEqual({ content: 30 });
    expect(refusal(() => parsePolicyInput({ classes: { content: 60 } }, caps.licensed))?.message).toBe('your plan allows up to 30 days');
    // A cap the plan gains waits out the grace: the saved 90 stands until then, read back from the provider's store.
    expect(resolveClasses(await loadPolicy(db, NOW), undefined, caps.inForce).content.days).toBe(90);
    const due = await tenantPlanCaps(db, tenantId, { now: new Date(NOW.getTime() + 15 * DAY) });
    expect(resolveClasses(await loadPolicy(db, NOW), undefined, due.inForce).content).toMatchObject({ days: 30, source: 'plan-cap' });
  });
});
