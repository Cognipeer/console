/**
 * Whether a service is on for a tenant.
 *
 * Two switches, both optional and both only ever turn things OFF:
 *
 *   environment  CONSOLE_DISABLED_SERVICES turns the listed services off for the
 *                whole deployment; CONSOLE_ENABLED_SERVICES, when set, keeps
 *                only the listed ones on. A ceiling: a license cannot turn a
 *                service back on.
 *   license      the tenant license's `services` claim: `allow` keeps only the
 *                listed services on, `deny` turns the listed ones off. A license
 *                without the claim (every license issued before it existed)
 *                changes nothing, and neither does an expired one — the tenant
 *                falls back to the free tier, which has no claim.
 *
 * A license is a package: a package module (`isPackageModule`: portals, flows,
 * mcp-hub, connectors, sandbox, …) is on only when the license's `allow` names
 * it, whatever the license type. A license without an allow list gets none of
 * them, except an ENTERPRISE license issued before packages existed, which
 * keeps every one (`licenseKeepsEveryPackageModule`). The free trial (no
 * license, an expired one, or a FREE one) gets the deployment's default
 * package, if one is published.
 *
 * A module sold separately (`OPT_IN_SERVICES`) is off unless the license names
 * it in `allow`, even on a license that keeps every package module. The
 * environment can switch any of them off but never on.
 *
 * A service whose required service is off is off too (`SERVICE_REQUIRES`).
 * The always-on administration services are never off.
 *
 * Callers ask `assertServiceEnabled` at the point where the service does its
 * work (the API gate, a queue consumer, a scheduler, an agent tool binding), so
 * a switched-off service stops on every entry point, not only in the UI.
 *
 * "Does the license package include it?" is a separate question, answered by
 * the license alone (`isServiceLicensed`, `getUnlicensedServices`,
 * `isServiceLicensedFor`): the environment never makes an unlicensed service
 * licensed. A caller that needs "usable" asks both.
 */

import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { getRequestContext } from '@/lib/core/requestContext';
import { SingleFlight } from '@/lib/core/singleFlight';
import { getDatabase } from '@/lib/database';
import { PACKAGE_UPGRADE_HINT } from '@/lib/license/packageMessages';
import { isAppGrantId } from '@/lib/license/appGrants';
import type { LicenseServiceClaim } from '@/lib/license/license-manager';
import { getDefaultEntitlements } from '@/lib/license/defaultEntitlements';
import { resolveLiveLicenseForTenant } from '@/lib/license/tenantLicense';
import { canonicalServiceId, canonicalServiceIds } from '@/lib/services/legacyServiceIds';
import {
  isAlwaysOnService,
  isKnownService,
  isOptInService,
  isPackageModule,
  LICENSED_WITH,
  listSwitchableServices,
  SERVICE_REQUIRES,
} from './catalog';

const logger = createLogger('service-availability');

export type ServiceSwitchSource = 'env' | 'license';

export interface ServiceOff {
  service: string;
  source: ServiceSwitchSource;
  /** Set when the service is off only because a service it requires is off. */
  via?: string;
}

export interface ServiceSwitchInput {
  env: { disabled: readonly string[]; enabled: readonly string[] };
  license?: LicenseServiceClaim | null;
  /**
   * True when a package module (`isPackageModule`) the license does not name is still on: an ENTERPRISE license
   * issued without an allow list (before packages existed), or no tenant to read a license for. Otherwise a package
   * module is on only when the license's allow list names it. An opt-in module needs to be named either way.
   */
  allPackageModules?: boolean;
}

/**
 * Whether the license names the service off. With an allow list, everything it leaves out is off; without one, a
 * package module is off unless the license keeps every one, and an opt-in module is off. The deny list adds to both.
 */
function offByLicense(
  service: string,
  allow: ReadonlySet<string> | null,
  deny: ReadonlySet<string>,
  allPackageModules: boolean,
): boolean {
  if (deny.has(service)) return true;
  if (allow) return !allow.has(service);
  if (isOptInService(service)) return true;
  return isPackageModule(service) && !allPackageModules;
}

/**
 * The pure decision: which services are off, and why. Exported for tests and
 * for the license page, which shows the outcome of a claim.
 */
export function computeDisabledServices(input: ServiceSwitchInput): ReadonlyMap<string, ServiceOff> {
  const { env, license } = input;
  const envAllow = env.enabled.length > 0 ? new Set(env.enabled) : null;
  const envDeny = new Set(env.disabled);
  const licenseAllow = license?.allow ? new Set(license.allow) : null;
  const licenseDeny = new Set(license?.deny ?? []);
  const allPackageModules = input.allPackageModules === true;

  const off = new Map<string, ServiceOff>();
  const services = listSwitchableServices();
  for (const service of services) {
    if (LICENSED_WITH[service]) {
      // On and off with the service it is part of (the loop below), unless switched off by name.
      if (envDeny.has(service)) off.set(service, { service, source: 'env' });
      else if (licenseDeny.has(service)) off.set(service, { service, source: 'license' });
      continue;
    }
    if ((envAllow && !envAllow.has(service)) || envDeny.has(service)) {
      off.set(service, { service, source: 'env' });
    } else if (offByLicense(service, licenseAllow, licenseDeny, allPackageModules)) {
      off.set(service, { service, source: 'license' });
    }
  }

  // Off with what it requires, to any depth (portals → agents → models).
  for (let changed = true; changed;) {
    changed = false;
    for (const service of services) {
      if (off.has(service)) continue;
      const missing = (SERVICE_REQUIRES[service] ?? []).find((required) => off.has(required));
      if (missing) {
        off.set(service, { service, source: off.get(missing)!.source, via: missing });
        changed = true;
      }
    }
  }
  return off;
}

const NO_ENV_SWITCHES: ServiceSwitchInput['env'] = { disabled: [], enabled: [] };

/**
 * The license half of the decision: the services the license alone leaves out (its package), with what they require.
 * The environment is not read. It can switch a licensed service off but never make an unlicensed one licensed, and
 * `computeDisabledServices` names only the first reason (the environment's), so a license question asks this.
 */
export function computeUnlicensedServices(
  input: Pick<ServiceSwitchInput, 'license' | 'allPackageModules'>,
): ReadonlyMap<string, ServiceOff> {
  return computeDisabledServices({ env: NO_ENV_SWITCHES, ...input });
}

function envSwitches(): ServiceSwitchInput['env'] {
  // Absent only in a hand-built config (a test's partial mock): nothing is off.
  const env = getConfig().services ?? NO_ENV_SWITCHES;
  // An environment written before a service was renamed still lists the old id.
  return { ...env, disabled: canonicalServiceIds(env.disabled), enabled: canonicalServiceIds(env.enabled) };
}

/**
 * Config errors for the boot check (see validateConfig in bootstrap): an
 * unknown or always-on id in the environment is a typo or a misunderstanding,
 * and silently ignoring it would leave a service on that the operator believes
 * is off.
 */
export function validateServiceSwitchConfig(env: ServiceSwitchInput['env']): Array<{ key: string; message: string }> {
  const errors: Array<{ key: string; message: string }> = [];
  for (const [key, ids] of [['CONSOLE_DISABLED_SERVICES', env.disabled], ['CONSOLE_ENABLED_SERVICES', env.enabled]] as const) {
    // A pre-rename id ('gpu-fleet') is read as the service it names now (envSwitches), so it is not unknown.
    const unknown = ids.filter((id) => !isKnownService(canonicalServiceId(id)));
    if (unknown.length > 0) {
      errors.push({ key, message: `Unknown service id(s): ${unknown.join(', ')}. Known: ${listSwitchableServices().join(', ')}` });
    }
  }
  const alwaysOn = env.disabled.filter((id) => isAlwaysOnService(id));
  if (alwaysOn.length > 0) {
    errors.push({ key: 'CONSOLE_DISABLED_SERVICES', message: `These services cannot be switched off: ${alwaysOn.join(', ')}` });
  }
  return errors;
}

/**
 * Service ids in a license claim this build does not know. They are ignored —
 * a license issued for a newer release must not break an older one — but the
 * activation reports them.
 */
export function unknownLicenseServiceIds(claim: LicenseServiceClaim | null | undefined): string[] {
  const ids = [...(claim?.allow ?? []), ...(claim?.deny ?? [])];
  // An app grant (`apps.<app id>`) is not a service but is understood: the Apps module reads it.
  return [...new Set(ids.filter((id) => !isAppGrantId(id) && !isKnownService(canonicalServiceId(id))))];
}

// A short local memo on top of the shared 30 s license cache: the API gate and
// the model runtime ask on every call, and the shared cache is a network hop.
// The license endpoints clear it on this node; other nodes follow within MEMO_MS.
const MEMO_MS = 3_000;

interface TenantSwitches {
  at: number;
  /** Environment and license: what is off, with the first reason. */
  off: ReadonlyMap<string, ServiceOff>;
  /** The license alone (`computeUnlicensedServices`); null when the license could not be read. */
  unlicensed: ReadonlyMap<string, ServiceOff> | null;
}

const memo = new Map<string, TenantSwitches>();
// One lookup per tenant at a time: concurrent callers of a cold or just-cleared entry share it.
const switchesFlight = new SingleFlight<TenantSwitches>();
// The memo is per tenant that was asked about on this process; bounded so a long-lived node cannot grow it forever.
const MEMO_MAX_ENTRIES = 5_000;

let clearGeneration = 0;

export function clearServiceAvailabilityMemo(tenantId?: string): void {
  clearGeneration += 1;
  if (tenantId) {
    memo.delete(tenantId);
    switchesFlight.forget(tenantId);
  } else {
    memo.clear();
    switchesFlight.forget();
  }
}

function pruneMemo(now: number): void {
  if (memo.size < MEMO_MAX_ENTRIES) return;
  for (const [key, entry] of memo) {
    if (now - entry.at >= MEMO_MS) memo.delete(key);
  }
  // Still full of live entries (thousands of active tenants): drop the oldest inserted ones.
  for (const key of memo.keys()) {
    if (memo.size < MEMO_MAX_ENTRIES) break;
    memo.delete(key);
  }
}

/**
 * A license is a package: its `services` claim decides the modules and its `plan` claim the limits. The license type
 * decides neither. It is read in two places only:
 *
 *   - FREE (or no active license) is the free trial, which gets the deployment's default package
 *     (`defaultEntitlements`);
 *   - an ENTERPRISE license without an allow list, which every license issued before packages existed is, keeps every
 *     package module (this function).
 *
 * STARTER, PROFESSIONAL and ON_PREMISE are paid licenses like ENTERPRISE: they get the modules their allow list names.
 */
export function licenseKeepsEveryPackageModule(
  licenseType: unknown,
  services: LicenseServiceClaim | null | undefined,
): boolean {
  return licenseType === 'ENTERPRISE' && !services?.allow;
}

/**
 * The license half of the switch input for one tenant's effective license: its package (the `services` claim) and
 * whether it keeps every package module. A free-trial tenant without a claim of its own gets the deployment's default
 * package (the Free package the CRM publishes, if any); with none, the trial gets no package module.
 */
export function licenseServiceInput(
  license: { licenseType?: string | null; services?: LicenseServiceClaim | null },
): Pick<ServiceSwitchInput, 'license' | 'allPackageModules'> {
  let claim = license.services ?? null;
  if (!claim && license.licenseType === 'FREE') claim = getDefaultEntitlements()?.services ?? null;
  return { license: claim, allPackageModules: licenseKeepsEveryPackageModule(license.licenseType, claim) };
}

/**
 * Whether `service` is on for a tenant with this effective license (environment and license; no lookup). For code
 * that already holds the tenant record (sign-in, public webhooks). Its async twin is `isServiceEnabled`.
 */
export function isServiceEnabledForLicense(
  license: { licenseType?: string | null; services?: LicenseServiceClaim | null },
  service: string,
): boolean {
  if (isAlwaysOnService(service)) return true;
  return !computeDisabledServices({ env: envSwitches(), ...licenseServiceInput(license) }).has(service);
}

/**
 * Whether this effective license's package includes `service` (no lookup). The environment is not read: a license
 * question. Code that serves the service asks `isServiceEnabledForLicense`, which applies both.
 */
export function isServiceLicensedFor(
  license: { licenseType?: string | null; services?: LicenseServiceClaim | null },
  service: string,
): boolean {
  if (isAlwaysOnService(service)) return true;
  return !computeUnlicensedServices(licenseServiceInput(license)).has(service);
}

// Unread, the license grants no package module (fail closed); the other services stay as the environment has them.
const UNREAD_LICENSE: Pick<ServiceSwitchInput, 'license' | 'allPackageModules'> = { license: null, allPackageModules: false };

async function tenantSwitches(tenantId: string): Promise<TenantSwitches> {
  const cached = memo.get(tenantId);
  if (cached && Date.now() - cached.at < MEMO_MS) return cached;
  return switchesFlight.run(tenantId, async () => {
    // Taken before the read: a clear while it runs (a licence change) leaves this result out of the memo.
    const generation = clearGeneration;
    let input: Pick<ServiceSwitchInput, 'license' | 'allPackageModules'> | null = null;
    try {
      input = licenseServiceInput(await resolveLiveLicenseForTenant(tenantId));
    } catch (error) {
      // An unreadable license must not take every service down: the environment
      // still applies, and the next lookup (after the memo) tries the license again.
      // The failure is memoized for MEMO_MS too (the negative TTL), so a broken store is not hit per request.
      logger.warn('Could not read the tenant license for service switches', {
        tenantId, error: error instanceof Error ? error.message : String(error),
      });
    }
    const now = Date.now();
    const entry: TenantSwitches = {
      at: now,
      off: computeDisabledServices({ env: envSwitches(), ...(input ?? UNREAD_LICENSE) }),
      unlicensed: input ? computeUnlicensedServices(input) : null,
    };
    if (generation === clearGeneration) {
      pruneMemo(now);
      memo.set(tenantId, entry);
    }
    return entry;
  });
}

/** The services that are off for this tenant (empty when nothing is switched off). */
export async function getDisabledServices(tenantId: string): Promise<ReadonlyMap<string, ServiceOff>> {
  return (await tenantSwitches(tenantId)).off;
}

/**
 * The services the tenant's license package leaves out, with the environment not read; null when the license could
 * not be read. "Does the package include it?" asks this, never `getDisabledServices`: there a service the environment
 * switched off reads `source: 'env'` even when the license leaves it out too.
 */
export async function getUnlicensedServices(tenantId: string): Promise<ReadonlyMap<string, ServiceOff> | null> {
  return (await tenantSwitches(tenantId)).unlicensed;
}

/**
 * Whether the tenant's license package includes `service`; false when the license cannot be read (fail closed). The
 * environment is not read. Code that serves the service also asks `isServiceEnabled` / `assertServiceEnabled`.
 */
export async function isServiceLicensed(tenantId: string, service: string): Promise<boolean> {
  if (isAlwaysOnService(service)) return true;
  const unlicensed = await getUnlicensedServices(tenantId);
  return unlicensed !== null && !unlicensed.has(service);
}

/** True when the environment alone switches nothing off and no tenant lookup is needed to know it. */
function envSwitchesNothing(): boolean {
  const env = envSwitches();
  return env.disabled.length === 0 && env.enabled.length === 0;
}

const DB_NAME_TTL_MS = 60_000;
let tenantIdsByDbName: { at: number; map: Map<string, string> } | null = null;

// A name the list did not have is not looked up again for this long: otherwise every ask for a stray name would list
// every tenant. Kept per name, so a tenant created a moment ago is still found on the first ask for it.
const DB_NAME_MISS_MS = 10_000;
const DB_NAME_MISS_MAX_ENTRIES = 1_000;
const missedDbNames = new Map<string, number>();
const dbNameFlight = new SingleFlight<{ startedAt: number; ok: boolean }>();

async function readTenantDbNames(): Promise<{ startedAt: number; ok: boolean }> {
  const startedAt = Date.now();
  try {
    const tenants = await (await getDatabase()).listTenants();
    const map = new Map<string, string>();
    for (const tenant of tenants) {
      if (tenant.dbName && tenant._id) map.set(tenant.dbName, String(tenant._id));
    }
    tenantIdsByDbName = { at: startedAt, map };
    return { startedAt, ok: true };
  } catch (error) {
    // The names already known stay (a tenant's database name does not change); the next ask reads the list again.
    logger.warn('Could not list the tenants for a database name', {
      error: error instanceof Error ? error.message : String(error),
    });
    return { startedAt, ok: false };
  }
}

async function tenantIdForDbName(tenantDbName: string): Promise<string | null> {
  const askedAt = Date.now();
  const known = tenantIdsByDbName?.map.get(tenantDbName);
  if (known && tenantIdsByDbName && askedAt - tenantIdsByDbName.at <= DB_NAME_TTL_MS) return known;
  const missedAt = missedDbNames.get(tenantDbName);
  if (missedAt !== undefined && askedAt - missedAt < DB_NAME_MISS_MS) return null;

  const read = await dbNameFlight.run('all', readTenantDbNames);
  const found = tenantIdsByDbName?.map.get(tenantDbName) ?? null;
  if (found) {
    missedDbNames.delete(tenantDbName);
  } else if (read.ok && read.startedAt >= askedAt) {
    // (a shared read that began before this ask may predate the tenant: it is no proof that the name is unknown)
    if (missedDbNames.size >= DB_NAME_MISS_MAX_ENTRIES) missedDbNames.clear();
    missedDbNames.set(tenantDbName, askedAt);
  }
  return found;
}

/** Test hook: forget the db-name to tenant-id map. */
export function resetTenantDbNameMapForTests(): void {
  tenantIdsByDbName = null;
  missedDbNames.clear();
  dbNameFlight.forget();
}

/** Who is asking: a tenant id, else its database name (queue jobs and services often carry only that). */
export interface ServiceScope {
  tenantId?: string | null;
  tenantDbName?: string | null;
}

/** The tenant id a scope stands for (the id itself, the request's, or looked up from its database name). */
export async function resolveTenantId(scope: ServiceScope): Promise<string | null> {
  if (scope.tenantId) return String(scope.tenantId);
  const fromContext = getRequestContext()?.tenantId;
  if (fromContext) return fromContext;
  return scope.tenantDbName ? tenantIdForDbName(scope.tenantDbName) : null;
}

/**
 * Why `service` is off for this tenant, or null when it is on. `service` may also be an IAM service id that kept a
 * pre-rename name (Device Center's 'gpu-fleet', what the request gate passes): it answers for the service it names now.
 */
export async function serviceOffReason(scope: ServiceScope, requested: string): Promise<ServiceOff | null> {
  const service = canonicalServiceId(requested);
  if (isAlwaysOnService(service)) return null;
  const tenantId = await resolveTenantId(scope);
  if (!tenantId) {
    // No tenant to read a license for: only the environment can decide (a module sold separately stays off).
    if (envSwitchesNothing() && !isOptInService(service)) return null;
    return computeDisabledServices({ env: envSwitches(), allPackageModules: true }).get(service) ?? null;
  }
  return (await getDisabledServices(tenantId)).get(service) ?? null;
}

export async function isServiceEnabled(scope: ServiceScope, service: string): Promise<boolean> {
  return (await serviceOffReason(scope, service)) === null;
}

/**
 * A request for a switched-off service. 403 `service_disabled` when the
 * environment switched it off, 402 `service_not_licensed` when the tenant's
 * license does not include it. `statusCode` is set too, so a handler that only
 * rethrows still answers with the right status.
 */
export class ServiceDisabledError extends Error {
  readonly status: number;
  readonly statusCode: number;
  readonly code: 'service_disabled' | 'service_not_licensed';
  readonly service: string;
  readonly source: ServiceSwitchSource;
  readonly via?: string;
  /** Read by the queue providers: running the job again cannot make the service available. */
  readonly retryable = false;

  constructor(off: ServiceOff) {
    // Off by the license = not in the workspace's package: a package upgrade (wording in packageMessages.ts).
    const reason = off.source === 'env'
      ? 'is switched off on this deployment'
      : 'isn\'t included in your package';
    const upgrade = off.source === 'env' ? '' : ` ${PACKAGE_UPGRADE_HINT}`;
    const message = off.via
      ? `The "${off.service}" service is unavailable because the "${off.via}" service ${reason}.${upgrade}`
      : `The "${off.service}" service ${reason}.${upgrade}`;
    super(message);
    this.name = 'ServiceDisabledError';
    this.status = off.source === 'env' ? 403 : 402;
    this.statusCode = this.status;
    this.code = off.source === 'env' ? 'service_disabled' : 'service_not_licensed';
    this.service = off.service;
    this.source = off.source;
    this.via = off.via;
  }

  /** The JSON body every API surface sends (the client dialects embed `code` in their envelope). */
  toBody(): Record<string, unknown> {
    return {
      error: this.message,
      code: this.code,
      service: this.service,
      source: this.source,
      ...(this.via ? { via: this.via } : {}),
    };
  }
}

export async function assertServiceEnabled(scope: ServiceScope, service: string): Promise<void> {
  const off = await serviceOffReason(scope, service);
  if (off) throw new ServiceDisabledError(off);
}

export function isServiceDisabledError(error: unknown): error is ServiceDisabledError {
  return error instanceof ServiceDisabledError;
}

/**
 * Logged once per tenant and service per process when a guardrail or PII check
 * is skipped because its service is off: the operator chose to let traffic
 * through unchecked, and the log is the record of it. Returns true only for the
 * first report, which is also when `safetyCheckSkipped` writes its audit event.
 */
const reportedSkips = new Set<string>();
export function reportSkippedSafetyCheck(tenantKey: string, service: string, detail: Record<string, unknown> = {}): boolean {
  const key = `${tenantKey}:${service}`;
  if (reportedSkips.has(key)) return false;
  reportedSkips.add(key);
  logger.warn('Safety check skipped: its service is switched off', { tenant: tenantKey, service, ...detail });
  return true;
}

/** Test hook: forget which skips were already reported. */
export function resetReportedSafetyCheckSkipsForTests(): void {
  reportedSkips.clear();
}
