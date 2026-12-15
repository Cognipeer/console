/**
 * A license is a package: the modules a tenant gets come from its license's `services.allow`, not from its type.
 * The compatibility matrix of licenses issued before packages (ENTERPRISE / STARTER / PROFESSIONAL / ON_PREMISE /
 * FREE, with and without an allow list) and of the free trial (the Free package the CRM publishes).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type LiveLicense = { licenseType: string; services?: { allow?: string[]; deny?: string[] } };

const hoisted = vi.hoisted(() => ({
  license: { licenseType: 'FREE' } as LiveLicense,
  readFails: false,
  env: { disabled: [] as string[], enabled: [] as string[] },
}));

vi.mock('@/lib/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/config')>();
  return { ...actual, getConfig: () => ({ ...actual.getConfig(), services: hoisted.env }) };
});

vi.mock('@/lib/license/tenantLicense', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/license/tenantLicense')>();
  return {
    ...actual,
    resolveLiveLicenseForTenant: async () => {
      if (hoisted.readFails) throw new Error('license store down');
      return hoisted.license;
    },
  };
});

import {
  registerDefaultEntitlementsProvider,
  resetDefaultEntitlementsForTests,
} from '@/lib/license/defaultEntitlements';
import { LicenseManager } from '@/lib/license/license-manager';
import { isTenantModuleLicensed } from '@/lib/license/tenantLicense';
import { ENTERPRISE_API_RULES } from '@/lib/license/enterprise-access';
import { isAlwaysOnService, isPackageModule, listSwitchableServices } from '@/lib/services/availability/catalog';
import {
  clearServiceAvailabilityMemo,
  computeDisabledServices,
  computeUnlicensedServices,
  getDisabledServices,
  getUnlicensedServices,
  isServiceEnabled,
  isServiceEnabledForLicense,
  isServiceLicensedFor,
  licenseServiceInput,
} from '@/lib/services/availability/serviceAvailability';

const NO_ENV = { disabled: [], enabled: [] };

beforeEach(() => {
  resetDefaultEntitlementsForTests();
  clearServiceAvailabilityMemo();
  hoisted.license = { licenseType: 'FREE' };
  hoisted.readFails = false;
  hoisted.env = { disabled: [], enabled: [] };
});

/** The modules this test reads, on (true) or off (false) for one tenant license. */
async function modulesFor(license: LiveLicense): Promise<Record<string, boolean>> {
  hoisted.license = license;
  clearServiceAvailabilityMemo();
  const off = await getDisabledServices('t1');
  const ids = ['agents', 'rag', 'portals', 'flows', 'mcp-hub', 'connectors', 'sandbox', 'sso', 'agent-rooms', 'audit', 'iam'];
  return Object.fromEntries(ids.map((id) => [id, !off.has(id)]));
}

const STARTER_ALLOW = ['agents', 'models', 'prompts', 'rag', 'vector', 'files', 'memory', 'portals', 'flows', 'mcp', 'mcp-hub', 'tools', 'tracing'];

describe('package modules', () => {
  it('are the modules of ENTERPRISE_API_RULES', () => {
    for (const id of ['portals', 'flows', 'mcp-hub', 'connectors', 'channels', 'sandbox', 'realtime', 'sso', 'ldap', 'device-center', 'ai-app-gateway', 'agent-rooms']) {
      expect(isPackageModule(id)).toBe(true);
    }
    for (const id of ['agents', 'rag', 'models', 'tracing', 'audit', 'iam', 'browser', 'crawler']) {
      expect(isPackageModule(id)).toBe(false);
    }
  });

  it('are all switchable services, none always on: a module the switch cannot turn off would read as licensed', () => {
    const switchable = new Set(listSwitchableServices());
    for (const id of new Set(ENTERPRISE_API_RULES.map((rule) => rule.module))) {
      expect(switchable.has(id), id).toBe(true);
      expect(isAlwaysOnService(id), id).toBe(false);
    }
  });
});

describe('compatibility matrix (license → modules)', () => {
  it('ENTERPRISE without an allow list (issued before packages): every package module, as before', async () => {
    expect(await modulesFor({ licenseType: 'ENTERPRISE' })).toEqual({
      agents: true, rag: true, portals: true, flows: true, 'mcp-hub': true, connectors: true, sandbox: true, sso: true,
      'agent-rooms': false, audit: true, iam: true,
    });
  });

  it('ENTERPRISE with a deny list: everything but what it denies, as before', async () => {
    const modules = await modulesFor({ licenseType: 'ENTERPRISE', services: { deny: ['flows'] } });
    expect(modules.flows).toBe(false);
    expect(modules.portals).toBe(true);
    expect(modules['agent-rooms']).toBe(false);
  });

  it('ENTERPRISE with an allow list: exactly what it names, as before', async () => {
    const modules = await modulesFor({ licenseType: 'ENTERPRISE', services: { allow: ['agents', 'models', 'flows'] } });
    expect(modules).toMatchObject({ agents: true, flows: true, portals: false, rag: false, sandbox: false, audit: true, iam: true });
  });

  it.each(['STARTER', 'PROFESSIONAL', 'ON_PREMISE'])('%s with an allow list: the package modules it names (new)', async (licenseType) => {
    const modules = await modulesFor({ licenseType, services: { allow: STARTER_ALLOW } });
    expect(modules).toEqual({
      agents: true, rag: true, portals: true, flows: true, 'mcp-hub': true, connectors: false, sandbox: false, sso: false,
      'agent-rooms': false, audit: true, iam: true,
    });
  });

  it.each(['STARTER', 'PROFESSIONAL', 'ON_PREMISE'])('%s without an allow list: no package module, community services on (as before)', async (licenseType) => {
    expect(await modulesFor({ licenseType })).toEqual({
      agents: true, rag: true, portals: false, flows: false, 'mcp-hub': false, connectors: false, sandbox: false, sso: false,
      'agent-rooms': false, audit: true, iam: true,
    });
  });

  it('a module sold separately needs to be named, on any type', async () => {
    expect((await modulesFor({ licenseType: 'STARTER', services: { allow: [...STARTER_ALLOW, 'agent-rooms'] } }))['agent-rooms']).toBe(true);
    expect((await modulesFor({ licenseType: 'ENTERPRISE' }))['agent-rooms']).toBe(false);
  });

  it('the free trial gets the Free package the CRM publishes, package modules included', async () => {
    registerDefaultEntitlementsProvider(() => ({ services: { allow: ['agents', 'models', 'portals'] } }));
    const modules = await modulesFor({ licenseType: 'FREE' });
    expect(modules).toMatchObject({ agents: true, portals: true, flows: false, rag: false, audit: true, iam: true });
  });

  it('the free trial without a published package (or one without an allow list) gets no package module', async () => {
    expect(await modulesFor({ licenseType: 'FREE' })).toMatchObject({ agents: true, rag: true, portals: false, flows: false, sandbox: false });
    registerDefaultEntitlementsProvider(() => ({ services: { deny: ['rag'] } }));
    expect(await modulesFor({ licenseType: 'FREE' })).toMatchObject({ agents: true, rag: false, portals: false, flows: false });
  });

  it('a FREE license with its own allow list gets what it names', async () => {
    registerDefaultEntitlementsProvider(() => ({ services: { allow: ['agents', 'models'] } }));
    const modules = await modulesFor({ licenseType: 'FREE', services: { allow: ['agents', 'models', 'flows'] } });
    expect(modules).toMatchObject({ flows: true, portals: false });
  });

  it('an unreadable license grants no package module and leaves the community services on', async () => {
    hoisted.readFails = true;
    expect(await modulesFor({ licenseType: 'ENTERPRISE' })).toMatchObject({
      agents: true, rag: true, portals: false, flows: false, sandbox: false, audit: true,
    });
  });

  it('an expired license falls back to the free trial', () => {
    const expired = {
      _id: 't1',
      licenseId: 'lic-1',
      licenseStatus: 'active',
      licenseType: 'ENTERPRISE',
      licenseExpiresAt: new Date(Date.now() - 86_400_000),
      licensePayload: { licenseId: 'lic-1', licenseType: 'ENTERPRISE' },
    } as never;
    const effective = LicenseManager.getEffectiveLicenseForTenant(expired);
    expect(effective.licenseType).toBe('FREE');
    expect(isServiceEnabledForLicense(effective, 'portals')).toBe(false);
    expect(isServiceEnabledForLicense(effective, 'agents')).toBe(true);
  });
});

describe('computeDisabledServices', () => {
  it('keeps package modules on when nothing says otherwise and allPackageModules is set (no tenant)', () => {
    const off = computeDisabledServices({ env: NO_ENV, allPackageModules: true });
    expect(off.has('portals')).toBe(false);
    expect(off.has('agent-rooms')).toBe(true);
  });

  it('turns package modules off by default (fail closed)', () => {
    const off = computeDisabledServices({ env: NO_ENV });
    expect(off.get('portals')).toEqual({ service: 'portals', source: 'license' });
    expect(off.has('agents')).toBe(false);
  });

  it('switches a module off with what it requires, from the license', () => {
    const off = computeDisabledServices({ env: NO_ENV, license: { allow: ['portals'] } });
    expect(off.get('portals')).toMatchObject({ source: 'license', via: 'agents' });
  });

  it('lets the environment switch a licensed module off, never on', () => {
    expect(computeDisabledServices({ env: { disabled: ['flows'], enabled: [] }, license: { allow: ['flows'] } }).get('flows'))
      .toEqual({ service: 'flows', source: 'env' });
    // Listed by the environment but not by the package: still off, because of the license.
    expect(computeDisabledServices({ env: { disabled: [], enabled: ['flows'] }, license: { allow: ['agents'] } }).get('flows'))
      .toEqual({ service: 'flows', source: 'license' });
  });
});

describe('isServiceEnabledForLicense', () => {
  it('reads the package, not the type', () => {
    expect(isServiceEnabledForLicense({ licenseType: 'STARTER', services: { allow: ['sso'] } }, 'sso')).toBe(true);
    expect(isServiceEnabledForLicense({ licenseType: 'ENTERPRISE', services: { allow: ['agents'] } }, 'sso')).toBe(false);
    expect(isServiceEnabledForLicense({ licenseType: 'ENTERPRISE' }, 'sso')).toBe(true);
    expect(isServiceEnabledForLicense({ licenseType: 'PROFESSIONAL' }, 'sso')).toBe(false);
  });

  it('never switches off an always-on service', () => {
    expect(isServiceEnabledForLicense({ licenseType: 'STARTER', services: { allow: ['agents'] } }, 'audit')).toBe(true);
    expect(isServiceEnabledForLicense({ licenseType: 'STARTER', services: { allow: ['agents'] } }, 'iam')).toBe(true);
  });
});

describe('isTenantModuleLicensed', () => {
  it('is true for a module the package names, false for one it leaves out', async () => {
    hoisted.license = { licenseType: 'STARTER', services: { allow: STARTER_ALLOW } };
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
    expect(await isTenantModuleLicensed('t1', 'sandbox')).toBe(false);
  });

  it('does not read an environment switch as a missing license', async () => {
    hoisted.license = { licenseType: 'STARTER', services: { allow: STARTER_ALLOW } };
    hoisted.env = { disabled: ['flows'], enabled: [] };
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(true);
  });

  it('fails closed without a tenant or with an unreadable license', async () => {
    expect(await isTenantModuleLicensed(undefined, 'flows')).toBe(false);
    hoisted.readFails = true;
    expect(await isTenantModuleLicensed('t1', 'flows')).toBe(false);
  });
});

/**
 * The environment can switch a licensed module off; it must never make an unlicensed one read as licensed. Each case
 * pairs a module the license includes with one it leaves out, under the same environment restriction.
 */
describe('license entitlement × environment switches', () => {
  const STARTER_NARROW: LiveLicense = { licenseType: 'STARTER', services: { allow: ['agents', 'models'] } };

  /** The license answer and the availability answer for one tenant, read fresh (no memo between cases). */
  async function answers(module: string): Promise<{ licensed: boolean; enabled: boolean }> {
    clearServiceAvailabilityMemo();
    const licensed = await isTenantModuleLicensed('t1', module);
    const enabled = await isServiceEnabled({ tenantId: 't1' }, module);
    return { licensed, enabled };
  }

  it('regression: a STARTER package without portals stays unlicensed for portals when the environment also switches portals off', async () => {
    hoisted.license = STARTER_NARROW;
    hoisted.env = { disabled: ['portals'], enabled: [] };
    expect(await answers('portals')).toEqual({ licensed: false, enabled: false });
    expect((await getUnlicensedServices('t1'))?.get('portals')).toEqual({ service: 'portals', source: 'license' });
    // The availability map still names the environment first: that is why a license question must not read it.
    expect((await getDisabledServices('t1')).get('portals')).toEqual({ service: 'portals', source: 'env' });
  });

  it('CONSOLE_DISABLED_SERVICES: a licensed module stays licensed (but off), an unlicensed one stays unlicensed', async () => {
    hoisted.license = { licenseType: 'STARTER', services: { allow: ['agents', 'models', 'flows'] } };
    hoisted.env = { disabled: ['flows', 'portals'], enabled: [] };
    expect(await answers('flows')).toEqual({ licensed: true, enabled: false });
    expect(await answers('portals')).toEqual({ licensed: false, enabled: false });
  });

  it('CONSOLE_ENABLED_SERVICES that omits the module: a licensed module stays licensed (but off), an unlicensed one stays unlicensed', async () => {
    hoisted.license = { licenseType: 'STARTER', services: { allow: ['agents', 'models', 'flows'] } };
    hoisted.env = { disabled: [], enabled: ['agents', 'models'] };
    expect(await answers('flows')).toEqual({ licensed: true, enabled: false });
    expect(await answers('portals')).toEqual({ licensed: false, enabled: false });
    expect(await answers('agents')).toEqual({ licensed: true, enabled: true });
  });

  it('both allow lists omit the module: unlicensed', async () => {
    hoisted.license = STARTER_NARROW;
    hoisted.env = { disabled: [], enabled: ['agents', 'models'] };
    expect(await answers('portals')).toEqual({ licensed: false, enabled: false });
  });

  it('an explicit license deny: the denied module stays unlicensed with or without an environment switch; the others stay licensed', async () => {
    hoisted.license = { licenseType: 'ENTERPRISE', services: { deny: ['flows'] } };
    expect(await answers('flows')).toEqual({ licensed: false, enabled: false });
    expect(await answers('portals')).toEqual({ licensed: true, enabled: true });
    hoisted.env = { disabled: ['flows', 'portals'], enabled: [] };
    expect(await answers('flows')).toEqual({ licensed: false, enabled: false });
    expect(await answers('portals')).toEqual({ licensed: true, enabled: false });
  });

  it('an unreadable license: nothing is licensed, whether the license would name the module or not, with or without an environment switch', async () => {
    hoisted.readFails = true;
    hoisted.license = { licenseType: 'ENTERPRISE', services: { allow: ['agents', 'models', 'portals'] } };
    expect(await answers('portals')).toEqual({ licensed: false, enabled: false });
    expect(await answers('flows')).toEqual({ licensed: false, enabled: false });
    hoisted.env = { disabled: ['portals', 'flows'], enabled: [] };
    expect(await answers('portals')).toEqual({ licensed: false, enabled: false });
    expect(await answers('flows')).toEqual({ licensed: false, enabled: false });
    clearServiceAvailabilityMemo();
    expect(await getUnlicensedServices('t1')).toBeNull();
  });

  it('a required service: the license decides through it, the environment only switches the module off', async () => {
    // The license leaves out what portals requires: portals is unlicensed, whatever the environment says.
    hoisted.license = { licenseType: 'STARTER', services: { allow: ['portals'] } };
    hoisted.env = { disabled: ['agents'], enabled: [] };
    expect(await answers('portals')).toEqual({ licensed: false, enabled: false });
    expect((await getUnlicensedServices('t1'))?.get('portals')).toMatchObject({ source: 'license', via: 'agents' });
    // The license includes the whole chain and the environment switches agents off: portals is licensed but off.
    hoisted.license = { licenseType: 'STARTER', services: { allow: ['portals', 'agents', 'models'] } };
    expect(await answers('portals')).toEqual({ licensed: true, enabled: false });
    expect((await getDisabledServices('t1')).get('portals')).toEqual({ service: 'portals', source: 'env', via: 'agents' });
  });

  it('getUnlicensedServices lists what the package leaves out, never what only the environment switches off', async () => {
    hoisted.license = STARTER_NARROW;
    hoisted.env = { disabled: ['agents', 'portals'], enabled: [] };
    const unlicensed = await getUnlicensedServices('t1');
    expect(unlicensed?.has('portals')).toBe(true);
    expect(unlicensed?.has('agents')).toBe(false);
    expect([...(unlicensed?.values() ?? [])].every((entry) => entry.source === 'license')).toBe(true);
  });

  it('isServiceLicensedFor (no lookup) reads the license only; isServiceEnabledForLicense applies the environment too', () => {
    hoisted.env = { disabled: ['portals', 'flows'], enabled: [] };
    const narrow = { licenseType: 'STARTER', services: { allow: ['agents', 'models'] } };
    const wide = { licenseType: 'STARTER', services: { allow: ['agents', 'models', 'portals', 'flows'] } };
    expect(isServiceLicensedFor(narrow, 'portals')).toBe(false);
    expect(isServiceEnabledForLicense(narrow, 'portals')).toBe(false);
    expect(isServiceLicensedFor(wide, 'portals')).toBe(true);
    expect(isServiceEnabledForLicense(wide, 'portals')).toBe(false);
    expect(isServiceLicensedFor(narrow, 'audit')).toBe(true);
  });

  it('for every service, license and environment: the environment never turns an unlicensed answer into licensed, and only ever switches off', async () => {
    const licenses: LiveLicense[] = [
      { licenseType: 'ENTERPRISE' },
      { licenseType: 'ENTERPRISE', services: { deny: ['flows', 'agents'] } },
      { licenseType: 'STARTER', services: { allow: ['agents', 'models'] } },
      { licenseType: 'STARTER', services: { allow: STARTER_ALLOW } },
      { licenseType: 'PROFESSIONAL' },
      { licenseType: 'FREE' },
    ];
    const services = listSwitchableServices();
    const envs = [
      { disabled: [], enabled: [] },
      { disabled: services, enabled: [] },
      { disabled: [], enabled: ['agents'] },
      { disabled: ['agents', 'portals', 'models'], enabled: [] },
    ];
    for (const license of licenses) {
      const unlicensedAlone = computeUnlicensedServices(licenseServiceInput(license));
      for (const env of envs) {
        hoisted.license = license;
        hoisted.env = env;
        clearServiceAvailabilityMemo();
        const unlicensed = await getUnlicensedServices('t1');
        const off = await getDisabledServices('t1');
        for (const service of services) {
          const label = `${license.licenseType} ${JSON.stringify(license.services ?? {})} env=${JSON.stringify(env)} ${service}`;
          expect(unlicensed?.has(service), label).toBe(unlicensedAlone.has(service));
          expect(await isTenantModuleLicensed('t1', service), label).toBe(!unlicensedAlone.has(service));
          if (unlicensedAlone.has(service)) expect(off.has(service), label).toBe(true);
        }
      }
    }
  });
});
