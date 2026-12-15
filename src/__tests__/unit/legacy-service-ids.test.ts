import { describe, expect, it } from 'vitest';
import { canonicalServiceId, canonicalServiceIds } from '@/lib/services/legacyServiceIds';
import { normalizeLicenseServiceClaim } from '@/lib/license/license-manager';
import { normalizeServicePermissions } from '@/lib/security/rbac';
import { listSwitchableServices, serviceLabel } from '@/lib/services/availability/catalog';
import {
  computeDisabledServices,
  unknownLicenseServiceIds,
  validateServiceSwitchConfig,
  type ServiceSwitchInput,
} from '@/lib/services/availability/serviceAvailability';
import { getDashboardServices, servicesLeftOutOfMenu } from '@/lib/utils/dashboardServices';

/** The menu's service ids for an owner, under the given switches (what the dashboard layout hands the menu). */
const menuUnder = (switches: ServiceSwitchInput) =>
  getDashboardServices({
    role: 'owner',
    isTenantAdmin: true,
    isOnPrem: true,
    planUsageEnabled: true,
    disabledServices: servicesLeftOutOfMenu(computeDisabledServices(switches).values()),
  }).map((service) => service.id);
const NO_ENV = { disabled: [], enabled: [] };

// Licences are signed and roles are stored: both may still name the service by its pre-rename id.
describe('renamed service ids (gpu-fleet → device-center)', () => {
  it('maps the old id to the current one and leaves others alone', () => {
    expect(canonicalServiceId('gpu-fleet')).toBe('device-center');
    expect(canonicalServiceId('device-center')).toBe('device-center');
    expect(canonicalServiceId('sandbox')).toBe('sandbox');
    expect(canonicalServiceIds(['gpu-fleet', 'device-center', 'sandbox'])).toEqual(['device-center', 'sandbox']);
  });

  it('treats names an object inherits as unknown ids, not as renamed ones', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(canonicalServiceId(name)).toBe(name);
    }
    expect(canonicalServiceIds(['constructor', 'gpu-fleet'])).toEqual(['constructor', 'device-center']);
  });

  it('reads an old licence claim as the current id', () => {
    expect(normalizeLicenseServiceClaim({ allow: ['models', 'gpu-fleet'], deny: ['gpu-fleet'] })).toEqual({
      allow: ['models', 'device-center'],
      deny: ['device-center'],
    });
  });

  // IAM was not renamed: Device Center's IAM service id is still 'gpu-fleet' (saved policies and grants name it).
  it('keeps a role permission under the IAM id gpu-fleet, unmapped', () => {
    expect(normalizeServicePermissions({ 'gpu-fleet': 'admin', models: 'read' })).toEqual({
      'gpu-fleet': 'admin',
      models: 'read',
    });
    // 'device-center' is the platform service / licence id, never an IAM service.
    expect(normalizeServicePermissions({ 'device-center': 'admin' })).toEqual({});
  });

  // The menu gates Device Center's entry on its IAM id 'gpu-fleet'; a switch names the platform service. Either id
  // switched off still takes the entry away.
  it('hides the Device Center menu entry when it is switched off by its new or its old id', () => {
    // CONSOLE_DISABLED_SERVICES as the service switches read it.
    const menu = (disabled: string[]) =>
      menuUnder({ env: { disabled: canonicalServiceIds(disabled), enabled: [] }, allPackageModules: true });
    expect(menu([])).toContain('device-center');
    expect(menu(['device-center'])).not.toContain('device-center');
    expect(menu(['gpu-fleet'])).not.toContain('device-center');
  });

  // The IAM id is not a second service: a switch or a licence that names Device Center must be all it takes.
  // Production refuses to boot on an unknown id in the switches; a deployment configured before the rename must boot.
  it('accepts the old id in the environment switches and in a licence claim', () => {
    expect(validateServiceSwitchConfig({ disabled: ['gpu-fleet'], enabled: [] })).toEqual([]);
    expect(validateServiceSwitchConfig({ disabled: [], enabled: ['models', 'gpu-fleet'] })).toEqual([]);
    expect(unknownLicenseServiceIds({ allow: ['models', 'gpu-fleet'], deny: ['gpu-fleet'] })).toEqual([]);
    expect(validateServiceSwitchConfig({ disabled: ['gpu-flet'], enabled: [] })).toHaveLength(1);
  });

  it('knows Device Center as one switchable service, with its label', () => {
    expect(listSwitchableServices()).toContain('device-center');
    expect(listSwitchableServices()).not.toContain('gpu-fleet');
    expect(serviceLabel('device-center')).toBe('Device Center');
    expect(serviceLabel('gpu-fleet')).toBe('Device Center');
  });

  it('keeps the Device Center menu entry under an allow list that names it by its new or its old id', () => {
    const licensed = (allow: string[]) => menuUnder({ env: NO_ENV, license: normalizeLicenseServiceClaim({ allow }) });
    expect(licensed(['models', 'device-center'])).toContain('device-center');
    expect(licensed(['models', 'gpu-fleet'])).toContain('device-center');
    // Left out by the licence alone: the entry stays as the package upsell.
    expect(licensed(['models'])).toContain('device-center');

    // CONSOLE_ENABLED_SERVICES is an allow list too.
    const enabled = (ids: string[]) => menuUnder({ env: { disabled: [], enabled: canonicalServiceIds(ids) }, allPackageModules: true });
    expect(enabled(['models', 'device-center'])).toContain('device-center');
    expect(enabled(['models', 'gpu-fleet'])).toContain('device-center');
    expect(enabled(['models'])).not.toContain('device-center');
  });
});
