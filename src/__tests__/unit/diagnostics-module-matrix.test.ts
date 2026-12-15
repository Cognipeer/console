/**
 * The diagnostics module matrix (src/lib/diagnostics/moduleMatrix.ts) agrees with the gates.
 *
 * For every module and every combination of license package, environment switches and deployment mode, the matrix's
 * outcome must equal what the application decides: `isServiceEnabled` (what `assertServiceEnabled` and the API gate
 * use), `isServiceLicensed` (the package alone) and `checkEnterpriseApiAccess` (404 for an on-prem-only module on a
 * hosted deployment). The matrix reads those functions; this test keeps it from drifting into a decision of its own.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  services: { disabled: [] as string[], enabled: [] as string[] },
  deployment: { mode: 'onprem' as 'onprem' | 'saas', isOnPrem: true },
  license: { licenseType: 'STARTER' } as Record<string, unknown>,
  licenseThrows: false,
}));

vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  return {
    ...actual,
    getConfig: () => ({ ...actual.getConfig(), services: hoisted.services, deployment: hoisted.deployment }),
  };
});

vi.mock('@/lib/license/tenantLicense', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/license/tenantLicense')>();
  return {
    ...actual,
    resolveLiveLicenseForTenant: async () => {
      if (hoisted.licenseThrows) throw new Error('license store unreachable');
      return { ...hoisted.license };
    },
  };
});

vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => ({
    findTenantById: async (id: string) => ({ _id: id, slug: 'acme', dbName: 'tenant_acme', licenseType: 'STARTER' }),
    listTenants: async () => [{ _id: 'tenant-1', slug: 'acme', dbName: 'tenant_acme' }],
  })),
}));

import { buildModuleMatrix } from '@/lib/diagnostics/moduleMatrix';
import { checkEnterpriseApiAccess, ENTERPRISE_API_RULES } from '@/lib/license/enterprise-access';
import {
  clearServiceAvailabilityMemo,
  isServiceEnabled,
  isServiceLicensed,
} from '@/lib/services/availability/serviceAvailability';
import { listSwitchableServices } from '@/lib/services/availability/catalog';

const TENANT = 'tenant-1';

interface Scenario {
  name: string;
  services?: { disabled: string[]; enabled: string[] };
  license?: Record<string, unknown>;
  licenseThrows?: boolean;
  saas?: boolean;
}

const someServices = listSwitchableServices().slice(0, 6);

const SCENARIOS: Scenario[] = [
  { name: 'default STARTER license, nothing switched off' },
  { name: 'ENTERPRISE license without a package list (keeps every package module)', license: { licenseType: 'ENTERPRISE' } },
  { name: 'package denies rag', license: { licenseType: 'ENTERPRISE', services: { deny: ['rag'] } } },
  { name: 'package allows a few services only', license: { licenseType: 'ENTERPRISE', services: { allow: someServices } } },
  { name: 'environment switches rag off', services: { disabled: ['rag'], enabled: [] } },
  { name: 'environment enables only models', services: { disabled: [], enabled: ['models'] } },
  { name: 'license unreadable', licenseThrows: true },
  { name: 'hosted deployment', saas: true, license: { licenseType: 'ENTERPRISE' } },
  { name: 'hosted deployment, env and package both narrow', saas: true, services: { disabled: ['rag'], enabled: [] }, license: { licenseType: 'ENTERPRISE', services: { deny: ['models'] } } },
];

beforeEach(() => {
  hoisted.services = { disabled: [], enabled: [] };
  hoisted.deployment = { mode: 'onprem', isOnPrem: true };
  hoisted.license = { licenseType: 'STARTER' };
  hoisted.licenseThrows = false;
  clearServiceAvailabilityMemo();
});

describe('module matrix = the application decision', () => {
  it.each(SCENARIOS)('$name', async (scenario) => {
    if (scenario.services) hoisted.services = scenario.services;
    if (scenario.license) hoisted.license = scenario.license;
    hoisted.licenseThrows = Boolean(scenario.licenseThrows);
    hoisted.deployment = scenario.saas ? { mode: 'saas', isOnPrem: false } : { mode: 'onprem', isOnPrem: true };
    clearServiceAvailabilityMemo();

    const matrix = await buildModuleMatrix(TENANT);
    expect(matrix.rows.length).toBeGreaterThan(10);
    expect(matrix.counts.enabled + matrix.counts.disabled).toBe(matrix.rows.length);

    for (const row of matrix.rows) {
      const rule = ENTERPRISE_API_RULES.find((candidate) => candidate.module === row.service && candidate.prefixes.length > 0);
      const hiddenHere = rule ? checkEnterpriseApiAccess(rule.prefixes[0], true, !scenario.saas)?.status === 404 : false;
      expect(row.offered, `${row.service} offered`).toBe(!hiddenHere);

      const gateSaysOn = await isServiceEnabled({ tenantId: TENANT }, row.service);
      expect(row.enabled, `${row.service} enabled`).toBe(gateSaysOn && !hiddenHere);

      if (row.kind === 'always-on') {
        expect(row.licensed).toBe(true);
      } else if (scenario.licenseThrows) {
        expect(row.licensed, `${row.service} licensed`).toBeNull();
      } else {
        expect(row.licensed, `${row.service} licensed`).toBe(await isServiceLicensed(TENANT, row.service));
      }

      expect(['on', 'always_on'].includes(row.reason), `${row.service} reason ${row.reason}`).toBe(row.enabled);
    }
  });

  it('names the reason: environment, package, required service, unreadable license, hosted', async () => {
    hoisted.services = { disabled: ['rag'], enabled: [] };
    let matrix = await buildModuleMatrix(TENANT);
    expect(matrix.rows.find((row) => row.service === 'rag')).toMatchObject({ enabled: false, reason: 'env_off', envOn: false });

    hoisted.services = { disabled: [], enabled: [] };
    hoisted.license = { licenseType: 'ENTERPRISE', services: { deny: ['rag'] } };
    clearServiceAvailabilityMemo();
    matrix = await buildModuleMatrix(TENANT);
    expect(matrix.rows.find((row) => row.service === 'rag')).toMatchObject({ enabled: false, reason: 'not_in_package', licensed: false, envOn: true });

    hoisted.licenseThrows = true;
    clearServiceAvailabilityMemo();
    matrix = await buildModuleMatrix(TENANT);
    const unreadable = matrix.rows.filter((row) => row.reason === 'license_unreadable');
    for (const row of unreadable) expect(row.licensed).toBeNull();

    hoisted.licenseThrows = false;
    hoisted.license = { licenseType: 'ENTERPRISE' };
    hoisted.deployment = { mode: 'saas', isOnPrem: false };
    clearServiceAvailabilityMemo();
    matrix = await buildModuleMatrix(TENANT);
    const onPremOnly = ENTERPRISE_API_RULES.filter((rule) => rule.requiresOnPrem).map((rule) => rule.module);
    for (const service of onPremOnly) {
      const row = matrix.rows.find((candidate) => candidate.service === service);
      if (row) expect(row).toMatchObject({ offered: false, enabled: false, reason: 'onprem_only' });
    }
    // Diagnostics itself is always on: support can always see why a module is off.
    expect(matrix.rows.find((row) => row.service === 'diagnostics')).toMatchObject({ kind: 'always-on', enabled: true });
  });

  it('shows no license secret: only the summary fields', async () => {
    hoisted.license = { licenseType: 'ENTERPRISE' };
    const matrix = await buildModuleMatrix(TENANT);
    expect(Object.keys(matrix.license ?? {}).sort()).toEqual([
      'daysLeft', 'error', 'expiresAt', 'keepsEveryPackageModule', 'licenseId', 'licenseType', 'organization', 'plan',
      'services', 'source', 'status',
    ]);
  });
});
