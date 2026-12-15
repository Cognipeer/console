/**
 * The module matrix: for every service of one tenant, whether its license package includes it, whether the
 * deployment's environment switches it off, whether this deployment offers it at all, and the outcome.
 *
 * It answers "why can't I see this module?". It never decides anything itself: every column is read from the
 * functions the gates use (`getDisabledServices` = what `assertServiceEnabled` refuses, `getUnlicensedServices` =
 * what `isTenantModuleLicensed` / `isServiceLicensed` answer, `ENTERPRISE_API_RULES` = the on-prem-only modules the
 * API answers 404 on a hosted deployment), so the matrix cannot disagree with what the application does.
 */

import { getConfig } from '@/lib/core/config';
import { getDatabase } from '@/lib/database';
import { ENTERPRISE_API_RULES } from '@/lib/license/enterprise-access';
import { LicenseManager } from '@/lib/license/license-manager';
import {
  ALWAYS_ON_SERVICES,
  isOptInService,
  isPackageModule,
  listSwitchableServices,
  serviceLabel,
} from '@/lib/services/availability/catalog';
import {
  getDisabledServices,
  getUnlicensedServices,
  licenseKeepsEveryPackageModule,
} from '@/lib/services/availability/serviceAvailability';
import { scrubText, withheldText } from './redact';

export type ModuleKind = 'always-on' | 'package' | 'opt-in' | 'standard';

/**
 * Why a module is on or off, most decisive first:
 *   on                       on for this tenant
 *   always_on                part of the administration surface; nothing can switch it off
 *   onprem_only              offered on self-hosted deployments only (the API answers 404 here)
 *   env_off                  the deployment's environment switches it off (CONSOLE_DISABLED_SERVICES / CONSOLE_ENABLED_SERVICES)
 *   env_off_required         a service it requires is switched off by the environment (`via`)
 *   not_in_package           the license package does not include it
 *   required_not_in_package  the license package does not include a service it requires (`via`)
 *   license_unreadable       the license could not be read; package modules stay off until it can be
 */
export type ModuleReason =
  | 'on'
  | 'always_on'
  | 'onprem_only'
  | 'env_off'
  | 'env_off_required'
  | 'not_in_package'
  | 'required_not_in_package'
  | 'license_unreadable';

export interface ModuleRow {
  service: string;
  label: string;
  kind: ModuleKind;
  /** The license package includes it (the license alone; null when the license could not be read). */
  licensed: boolean | null;
  /** The environment leaves it on. */
  envOn: boolean;
  /** This deployment offers it (false only for an on-prem-only module on a hosted deployment). */
  offered: boolean;
  /** The outcome: what the gates do. */
  enabled: boolean;
  reason: ModuleReason;
  /** The required service that switched it off, for the `*_required` reasons. */
  via?: string;
}

export interface LicenseSummary {
  licenseId: string | null;
  licenseType: string;
  status: string;
  source: string;
  expiresAt: string | null;
  /** Days until expiry (negative once expired); null without an expiry. */
  daysLeft: number | null;
  organization: string | null;
  plan: { id: string; name: string | null } | null;
  /** The package's module lists as the license names them (service ids only). */
  services: { allow: string[] | null; deny: string[] };
  /** An ENTERPRISE license issued before packages existed: it keeps every package module. */
  keepsEveryPackageModule: boolean;
  error: string | null;
}

export interface ModuleMatrix {
  tenant: { id: string; slug: string | null };
  license: LicenseSummary | null;
  rows: ModuleRow[];
  counts: { enabled: number; disabled: number };
}

function kindOf(service: string): ModuleKind {
  if (ALWAYS_ON_SERVICES.includes(service)) return 'always-on';
  if (isOptInService(service)) return 'opt-in';
  if (isPackageModule(service)) return 'package';
  return 'standard';
}

const ONPREM_ONLY: ReadonlySet<string> = new Set(
  ENTERPRISE_API_RULES.filter((rule) => rule.requiresOnPrem).map((rule) => rule.module),
);

/** The license fields the report shows (never the key, the raw payload or its signature). */
export function summarizeLicense(
  tenant: Parameters<typeof LicenseManager.getEffectiveLicenseForTenant>[0],
  now = Date.now(),
): LicenseSummary {
  const license = LicenseManager.getEffectiveLicenseForTenant(tenant);
  const expiresAt = license.expiresAt && !Number.isNaN(license.expiresAt.getTime()) ? license.expiresAt : null;
  const services = license.services ?? null;
  return {
    licenseId: license.licenseId ? String(license.licenseId) : null,
    licenseType: license.licenseType,
    status: license.status,
    source: license.source,
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    daysLeft: expiresAt ? Math.floor((expiresAt.getTime() - now) / 86_400_000) : null,
    organization: typeof license.payload?.customerName === 'string' ? scrubText(license.payload.customerName, 120) : null,
    plan: license.plan ? { id: String(license.plan.id), name: license.plan.name ? String(license.plan.name) : null } : null,
    services: {
      allow: Array.isArray(services?.allow) ? services!.allow.map(String) : null,
      deny: Array.isArray(services?.deny) ? services!.deny.map(String) : [],
    },
    keepsEveryPackageModule: licenseKeepsEveryPackageModule(license.licenseType, services),
    error: license.error ? withheldText(license.error) : null,
  };
}

/** The module matrix of one tenant. */
export async function buildModuleMatrix(tenantId: string): Promise<ModuleMatrix> {
  const isOnPrem = getConfig().deployment.isOnPrem;
  const db = await getDatabase();
  const tenant = await db.findTenantById(tenantId);
  const [off, unlicensed] = await Promise.all([getDisabledServices(tenantId), getUnlicensedServices(tenantId)]);

  const services = [...new Set([...ALWAYS_ON_SERVICES, ...listSwitchableServices()])];
  const rows: ModuleRow[] = services.map((service) => {
    const kind = kindOf(service);
    const label = serviceLabel(service);
    if (kind === 'always-on') {
      return { service, label, kind, licensed: true, envOn: true, offered: true, enabled: true, reason: 'always_on' };
    }
    const offReason = off.get(service);
    const licenseOff = unlicensed?.get(service);
    const licensed = unlicensed === null ? null : !licenseOff;
    const envOn = offReason?.source !== 'env';
    const offered = isOnPrem || !ONPREM_ONLY.has(service);
    const row: ModuleRow = {
      service,
      label,
      kind,
      licensed,
      envOn,
      offered,
      enabled: offered && !offReason,
      reason: 'on',
    };
    if (!offered) {
      row.reason = 'onprem_only';
    } else if (offReason?.source === 'env') {
      row.reason = offReason.via ? 'env_off_required' : 'env_off';
      if (offReason.via) row.via = offReason.via;
    } else if (offReason) {
      if (unlicensed === null) {
        row.reason = 'license_unreadable';
      } else {
        row.reason = offReason.via ? 'required_not_in_package' : 'not_in_package';
        if (offReason.via) row.via = offReason.via;
      }
    }
    return row;
  });
  rows.sort((a, b) => a.service.localeCompare(b.service));
  const enabled = rows.filter((row) => row.enabled).length;

  return {
    tenant: { id: tenantId, slug: tenant?.slug ?? null },
    license: tenant ? summarizeLicense(tenant) : null,
    rows,
    counts: { enabled, disabled: rows.length - enabled },
  };
}
