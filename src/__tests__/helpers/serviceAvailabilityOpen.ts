/**
 * A stand-in for the community service-availability module in tests that are
 * not about service switches: every service is on, and nothing reads the
 * configuration or a tenant license. Tests that mock `getConfig` or the
 * database with only the pieces they need would otherwise trip the real
 * module on its first lookup.
 *
 * The one real decision kept is the license package of a license the caller
 * already holds (`isServiceEnabledForLicense`, used by sign-in and the public
 * surfaces): it is pure, and tests of those surfaces check it.
 *
 * Use as
 *   vi.mock('@/lib/services/availability/serviceAvailability',
 *     async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());
 */
import { vi } from 'vitest';

type ServiceAvailabilityModule = typeof import('@/lib/services/availability/serviceAvailability');

export async function openServiceAvailability() {
  const actual = await vi.importActual<ServiceAvailabilityModule>('@/lib/services/availability/serviceAvailability');
  class ServiceDisabledError extends Error {
    status = 403;
    statusCode = 403;
    code = 'service_disabled' as const;
    toBody() { return { error: this.message, code: this.code }; }
  }
  const isServiceEnabledForLicense: ServiceAvailabilityModule['isServiceEnabledForLicense'] = (license, service) =>
    !actual.computeDisabledServices({ env: { disabled: [], enabled: [] }, ...actual.licenseServiceInput(license) }).has(service);
  return {
    ServiceDisabledError,
    serviceOffReason: async () => null,
    isServiceEnabled: async () => true,
    isServiceEnabledForLicense,
    isServiceLicensedFor: actual.isServiceLicensedFor,
    isServiceLicensed: async () => true,
    getUnlicensedServices: async () => new Map(),
    assertServiceEnabled: async () => undefined,
    isServiceDisabledError: (error: unknown) => error instanceof ServiceDisabledError,
    getDisabledServices: async () => new Map(),
    clearServiceAvailabilityMemo: () => undefined,
    reportSkippedSafetyCheck: () => undefined,
  };
}
