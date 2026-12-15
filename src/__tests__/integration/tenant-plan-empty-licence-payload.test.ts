/**
 * The plan a tenant without a licence is on, read through each real provider.
 *
 * `resolveTenantPlan` puts a tenant whose stored licence lapsed on the restricted plan (when the edition registers
 * one) and a tenant with no licence on the default plan. "Stored" is decided from the tenant row: a licence key, a
 * non-empty `licensePayload`, or a licence id other than 'FREE'. A new tenant is created without a payload and a
 * licence reset writes `licensePayload: null`, so on every provider such a tenant stays on the default plan.
 *
 * MongoDB returns the row as written; SQLite creates the tenant with `licensePayload: {}`, which must not count as a
 * stored licence either.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import type { LicensePlanClaim } from '@/lib/license/planClaim';

const h = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@/lib/database', () => ({ getDatabase: async () => h.db }));
vi.mock('@/lib/core/cache', () => ({
  getCache: async () => ({ get: async () => undefined, set: async () => undefined, del: async () => undefined }),
}));
vi.mock('@/lib/limits/mode', () => ({ planLimitsActive: () => true, effectivePlanLimitsMode: () => 'on' }));
// What the enterprise edition registers through the seam, reduced to what tells the two plans apart.
const DEFAULT_CLAIM = { v: 1, id: 'default', name: 'Default', limits: { apiRequestsPerMinute: 600 } } as unknown as LicensePlanClaim;
const RESTRICTED_CLAIM = { v: 1, id: 'restricted', name: 'Restricted', limits: { apiRequestsPerMinute: 30 } } as unknown as LicensePlanClaim;
vi.mock('@/enterprise/plan-limits', () => ({
  getDefaultPlanClaim: () => DEFAULT_CLAIM,
  getRestrictedPlanClaim: () => RESTRICTED_CLAIM,
}));

import { clearTenantPlanCacheForTests, resolveTenantPlan } from '@/lib/limits/tenantLimits';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('the plan of a tenant without a licence', (getDb) => {
  afterEach(() => clearTenantPlanCacheForTests());

  async function freeTenant(db: DatabaseProvider) {
    const slug = `plan-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // As bootstrapOrganization creates one.
    return db.createTenant({
      companyName: 'Plan', slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseId: 'FREE', licenseType: 'FREE', licenseStatus: 'free', ownerId: '',
    } as never);
  }

  async function planOf(db: DatabaseProvider, tenantId: string) {
    h.db = db;
    clearTenantPlanCacheForTests();
    return (await resolveTenantPlan(tenantId)).limits?.planName;
  }

  it('a new tenant is on the default plan', async () => {
    const db = getDb();
    const tenant = await freeTenant(db);
    expect(await planOf(db, String(tenant._id))).toBe('Default');
  });

  it('a tenant whose licence was reset is on the default plan', async () => {
    const db = getDb();
    const tenant = await freeTenant(db);
    // As POST /license/reset writes it.
    await db.updateTenant(String(tenant._id), {
      licenseExpiresAt: null, licenseId: 'FREE', licenseKey: null, licensePayload: null, licenseStatus: 'free', licenseType: 'FREE',
    } as never);
    expect(await planOf(db, String(tenant._id))).toBe('Default');
  });
});

describe('the decision itself, without a provider', () => {
  it('an empty payload is no licence; a non-empty one that no longer applies is a lapsed licence', async () => {
    h.db = { findTenantById: async () => ({ _id: 't-empty', licenseId: 'FREE', licenseStatus: 'free', licensePayload: {} }) };
    clearTenantPlanCacheForTests();
    expect((await resolveTenantPlan('t-empty')).limits?.planName).toBe('Default');
    h.db = { findTenantById: async () => ({ _id: 't-none', licenseId: 'FREE', licenseStatus: 'free' }) };
    clearTenantPlanCacheForTests();
    expect((await resolveTenantPlan('t-none')).limits?.planName).toBe('Default');
    h.db = { findTenantById: async () => ({ _id: 't-lapsed', licenseId: 'FREE', licenseStatus: 'free', licensePayload: { licenseType: 'PRO' } }) };
    clearTenantPlanCacheForTests();
    expect((await resolveTenantPlan('t-lapsed')).limits?.planName).toBe('Restricted');
  });
});
