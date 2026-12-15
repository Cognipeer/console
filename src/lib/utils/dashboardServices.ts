import {
  IconAbacus,
  IconApi,
  IconApps,
  IconArrowsSort,
  IconBell,
  IconBook2,
  IconBrain,
  IconBulb,
  IconCertificate,
  IconChecklist,
  IconClipboardList,
  IconClock,
  IconCode,
  IconCoins,
  IconCpu,
  IconCube,
  IconDeviceLaptop,
  IconFileText,
  IconFolder,
  IconHeadset,
  IconKey,
  IconLayoutDashboard,
  IconLayoutGrid,
  IconLock,
  IconMessageChatbot,
  IconPlug,
  IconPlugConnected,
  IconReportAnalytics,
  IconRobot,
  IconServerBolt,
  IconRoute,
  IconSettings,
  IconShield,
  IconSparkles,
  IconTimeline,
  IconTool,
  IconTrashX,
  IconUsers,
  IconVectorBezier,
  IconWebhook,
  IconWorld,
  IconWorldSearch,
  type Icon,
} from '@tabler/icons-react';
import platformServicesJson from '@/config/platform-services.json';
import type { DocPath } from '@/lib/docs/docsLinks';
import {
  getEffectiveServicePermission,
  type PermissionService,
  type ServicePermissionLevel,
  type UserRole,
  type UserServicePermissions,
} from '@/lib/security/rbac';

/* ──────────────────────────────────────────────────────────────────────────
   Icon registry — JSON references icons by string name, resolved here.
   Add a new entry to expose more Tabler icons to the platform-services.json
   schema. Unknown names fall back to IconCube.
   ────────────────────────────────────────────────────────────────────────── */

const ICON_REGISTRY = {
  IconAbacus,
  IconApi,
  IconApps,
  IconArrowsSort,
  IconBell,
  IconBook2,
  IconBrain,
  IconBulb,
  IconCertificate,
  IconChecklist,
  IconClipboardList,
  IconClock,
  IconCode,
  IconCoins,
  IconCpu,
  IconDeviceLaptop,
  IconFileText,
  IconFolder,
  IconHeadset,
  IconKey,
  IconLayoutDashboard,
  IconLock,
  IconMessageChatbot,
  IconPlug,
  IconPlugConnected,
  IconReportAnalytics,
  IconRobot,
  IconServerBolt,
  IconShield,
  IconSparkles,
  IconTimeline,
  IconTool,
  IconTrashX,
  IconUsers,
  IconVectorBezier,
  IconWebhook,
  IconWorld,
  IconWorldSearch,
} satisfies Record<string, Icon>;

export type PlatformIconName = keyof typeof ICON_REGISTRY;

export function resolveIcon(name: string): Icon {
  return ICON_REGISTRY[name as PlatformIconName] ?? IconCube;
}

/* ──────────────────────────────────────────────────────────────────────────
   Types
   ────────────────────────────────────────────────────────────────────────── */

export type DashboardServiceCategory = 'build' | 'data' | 'operate' | 'admin';

export type DashboardServiceDefinition = {
  /** `apps` is the Apps catalog: no permission service of its own, it is gated through `permission` (projects). */
  id: PermissionService | 'services-home' | 'usage' | 'apps';
  href: string;
  navLabelKey: string;
  navDescriptionKey: string;
  /** The service's page on the docs site (`docs-links` path): what Documentation opens while it is in view. */
  docsPath: DocPath;
  icon: Icon;
  /** Underlying icon name from `platform-services.json`. */
  iconName: PlatformIconName | string;
  category: DashboardServiceCategory;
  tags: string[];
  searchKeywords: string[];
  showInServicesHome?: boolean;
  tenantAdminOnly?: boolean;
  defaultPinned?: boolean;
  popular?: boolean;
  badge?: 'new';
  /** Gated to the ENTERPRISE tier; absent in the community build. */
  requiresEnterprise?: boolean;
  /** Only usable on a self-hosted (onprem) deployment — hidden entirely on SaaS. */
  requiresOnPrem?: boolean;
  /** The service whose permission level gates the entry, when it is not the entry's own id. */
  permission?: PermissionService;
  /** Shown only while plan limits are active on the deployment (`planUsageEnabled`). */
  requiresPlanUsage?: boolean;
  /** Closed-source overlay module that provides this service. */
  enterpriseModule?: string;
  /** Left out of the menus until the license package names `enterpriseModule` (no upgrade page meanwhile). */
  hiddenUntilLicensed?: boolean;
  /** Settings entry — shown in the Settings section of the left nav, not the services launcher. */
  isSettings?: boolean;
};

/* JSON schema mirror — used internally to type the raw config. */
interface RawPlatformServicesConfig {
  categories: {
    order: DashboardServiceCategory[];
    labels: Record<DashboardServiceCategory, string>;
  };
  services: Array<{
    id: string;
    href: string;
    icon: string;
    category: DashboardServiceCategory;
    navLabelKey: string;
    navDescriptionKey: string;
    docsPath: string;
    tags?: string[];
    searchKeywords?: string[];
    showInServicesHome?: boolean;
    tenantAdminOnly?: boolean;
    defaultPinned?: boolean;
    popular?: boolean;
    badge?: 'new';
    requiresEnterprise?: boolean;
    requiresOnPrem?: boolean;
    permission?: string;
    requiresPlanUsage?: boolean;
    enterpriseModule?: string;
    hiddenUntilLicensed?: boolean;
    settings?: boolean;
  }>;
}

const RAW = platformServicesJson as RawPlatformServicesConfig;

/* ──────────────────────────────────────────────────────────────────────────
   Public exports
   ────────────────────────────────────────────────────────────────────────── */

export const DASHBOARD_CATEGORY_LABELS: Record<DashboardServiceCategory, string> =
  RAW.categories.labels;

export const DASHBOARD_CATEGORY_ORDER: DashboardServiceCategory[] = RAW.categories.order;

const DASHBOARD_SERVICE_DEFINITIONS: DashboardServiceDefinition[] = RAW.services.map(
  (entry) => ({
    id: entry.id as DashboardServiceDefinition['id'],
    href: entry.href,
    navLabelKey: entry.navLabelKey,
    navDescriptionKey: entry.navDescriptionKey,
    docsPath: entry.docsPath as DocPath,
    icon: resolveIcon(entry.icon),
    iconName: entry.icon,
    category: entry.category,
    tags: entry.tags ?? [],
    searchKeywords: entry.searchKeywords ?? [],
    showInServicesHome: entry.showInServicesHome,
    tenantAdminOnly: entry.tenantAdminOnly,
    defaultPinned: entry.defaultPinned,
    popular: entry.popular,
    badge: entry.badge,
    requiresEnterprise: entry.requiresEnterprise,
    requiresOnPrem: entry.requiresOnPrem,
    permission: entry.permission as PermissionService | undefined,
    requiresPlanUsage: entry.requiresPlanUsage,
    enterpriseModule: entry.enterpriseModule,
    hiddenUntilLicensed: entry.hiddenUntilLicensed,
    isSettings: entry.settings,
  }),
);

type DashboardServicesOptions = {
  isTenantAdmin?: boolean;
  role?: UserRole;
  servicesHomeOnly?: boolean;
  servicePermissions?: UserServicePermissions;
  /**
   * What the policy engine allows the person per service in the ACTIVE project
   * (groups, policies and project limits included; `GET /api/auth/session`).
   * A service named here is judged by this level; a service the map does not
   * name, or no map at all (loading, or the engine could not answer), falls back
   * to the role-based level.
   */
  effectivePermissions?: Partial<Record<string, ServicePermissionLevel>> | null;
  /** Current deployment mode. Services marked `requiresOnPrem` are hidden entirely when false. */
  isOnPrem?: boolean;
  /** Plan limits are active on this deployment. Services marked `requiresPlanUsage` are hidden unless true. */
  planUsageEnabled?: boolean;
  /**
   * Service ids the menus leave out (`servicesLeftOutOfMenu` of `getDisabledServices`: the environment's switches
   * `CONSOLE_DISABLED_SERVICES` / `CONSOLE_ENABLED_SERVICES`, and the license's `services` claim where no upsell page
   * stands in for the service, dependents included). An entry whose own id, permission gate or enterprise module is
   * named here is not offered, and the service reads as 'none' for the pages that sit inside another service's menu.
   * The Services home entry is never hidden.
   */
  disabledServices?: readonly string[];
};

/**
 * The level the shell treats the person as having on a permission service: the
 * engine's answer for the active project when it names the service, else the
 * role-based level.
 */
function serviceLevelOf(
  options: Pick<DashboardServicesOptions, 'role' | 'servicePermissions' | 'effectivePermissions' | 'disabledServices'>,
  id: PermissionService,
): ServicePermissionLevel {
  const { role = 'user', servicePermissions = {}, effectivePermissions = null, disabledServices } = options;
  // A switched-off service is nobody's to use, whatever the role or the engine says.
  if (disabledServices?.includes(id)) return 'none';
  return effectivePermissions?.[id] ?? getEffectiveServicePermission({ role, servicePermissions }, id);
}

/**
 * Whether the person may use a permission service at all. It answers for the
 * pages that sit inside another service's menu (Webhooks, in Agents) and have no
 * service entry to be offered by, with the same level the services are judged by.
 */
export function canUseDashboardService(
  options: Pick<DashboardServicesOptions, 'role' | 'servicePermissions' | 'effectivePermissions' | 'disabledServices'>,
  id: PermissionService,
): boolean {
  return serviceLevelOf(options, id) !== 'none';
}

/**
 * Whether the person may create and change things in a permission service (write or admin), with the same level
 * the services are judged by. A picker offers "+ New …" only then; the gates still decide the request.
 */
export function canWriteDashboardService(
  options: Pick<DashboardServicesOptions, 'role' | 'servicePermissions' | 'effectivePermissions' | 'disabledServices'>,
  id: PermissionService,
): boolean {
  const level = serviceLevelOf(options, id);
  return level === 'write' || level === 'admin';
}

export function getDashboardServices(
  options: DashboardServicesOptions = {},
): DashboardServiceDefinition[] {
  const {
    isTenantAdmin = false,
    servicesHomeOnly = false,
    isOnPrem = false,
    planUsageEnabled = false,
    disabledServices = [],
  } = options;

  const levelOf = (id: PermissionService): ServicePermissionLevel => serviceLevelOf(options, id);
  const switchedOff = (id: string | undefined) => id !== undefined && disabledServices.includes(id);

  return DASHBOARD_SERVICE_DEFINITIONS.filter((service) => {
    if (service.requiresOnPrem && !isOnPrem) return false;
    if (service.requiresPlanUsage && !planUsageEnabled) return false;

    // The permission service that gates the entry (its own id unless `permission` names another).
    const gate = (service.permission ?? service.id) as PermissionService;

    if (service.id !== 'services-home') {
      // Switched off by the deployment or the license: the entry itself, the service that gates it, or
      // the enterprise module that provides it.
      if (switchedOff(service.id) || switchedOff(gate) || switchedOff(service.enterpriseModule)) return false;
      if (levelOf(gate) === 'none') return false;
    }

    if (
      service.tenantAdminOnly &&
      !isTenantAdmin &&
      service.id !== 'services-home' &&
      levelOf(gate) !== 'admin'
    ) {
      return false;
    }

    if (servicesHomeOnly && service.showInServicesHome === false) {
      return false;
    }

    return true;
  });
}

/**
 * Synthetic definition for the Settings section of the left nav. Not part of
 * the service registry — used as the sub-nav header when a settings page
 * (an entry with `settings: true`, grouped by SETTINGS_NAV_GROUPS) is active.
 */
export const SETTINGS_NAV_SECTION: DashboardServiceDefinition = {
  id: 'settings' as DashboardServiceDefinition['id'],
  href: '/dashboard/projects',
  navLabelKey: 'settings',
  navDescriptionKey: 'settingsDescription',
  docsPath: '/platform/guide/govern/multi-tenancy',
  icon: IconSettings,
  iconName: 'IconSettings',
  category: 'admin',
  tags: [],
  searchKeywords: [],
};

/**
 * A page that lives inside another service's sub-nav instead of being a service
 * of its own — searchable from the command palette, but with no launcher tile,
 * rail icon or path ownership (the section it sits in owns the path).
 */
export interface DashboardSubpage {
  id: string;
  /** The service whose sub-nav it is in. */
  parent: DashboardServiceDefinition['id'];
  /** The RBAC service that gates the page. */
  service: PermissionService;
  href: string;
  icon: Icon;
  navLabelKey: string;
  navDescriptionKey: string;
  tags: string[];
  searchKeywords: string[];
}

export const DASHBOARD_SUBPAGES: ReadonlyArray<DashboardSubpage> = [
  {
    // Project / tenant level, not per agent: what it announces is agent activity,
    // so it lives in the Agents menu (it used to be a Settings page).
    id: 'webhooks',
    parent: 'agents',
    service: 'webhooks',
    href: '/dashboard/agents/webhooks',
    icon: IconWebhook,
    navLabelKey: 'webhooks',
    navDescriptionKey: 'webhooksDescription',
    tags: ['webhooks', 'events', 'notifications', 'agents'],
    searchKeywords: ['webhook', 'event', 'callback', 'notification', 'olay', 'bildirim'],
  },
  {
    id: 'connectors-catalog',
    parent: 'connectors',
    service: 'connectors',
    href: '/dashboard/connectors/catalog',
    icon: IconLayoutGrid,
    navLabelKey: 'connectorsCatalog',
    navDescriptionKey: 'connectorsCatalogDescription',
    tags: ['connectors', 'catalog', 'integrations'],
    searchKeywords: ['connector catalog', 'add connector', 'integration', 'katalog', 'bağlayıcı ekle', 'entegrasyon'],
  },
  {
    // Runs of the project's flows, next to sessions and threads in Agent Observability.
    id: 'flow-runs',
    parent: 'tracing',
    service: 'flows',
    href: '/dashboard/tracing/flows',
    icon: IconRoute,
    navLabelKey: 'flowRuns',
    navDescriptionKey: 'flowRunsDescription',
    tags: ['flows', 'runs', 'observability', 'tracing'],
    searchKeywords: ['flow run', 'flow runs', 'workflow run', 'akış', 'akış çalıştırmaları', 'çalıştırma'],
  },
];

/** All known service definitions (does not honor permissions). */
export const ALL_DASHBOARD_SERVICES: ReadonlyArray<DashboardServiceDefinition> =
  DASHBOARD_SERVICE_DEFINITIONS;

/**
 * Enterprise pages that sit outside their module's service href, with the module whose upsell they
 * show (Abacus is the cost module's recommendation engine; its API is the `abacus` module).
 */
const ENTERPRISE_PAGES_OUTSIDE_SERVICE: ReadonlyArray<readonly [string, string]> = [
  ['/dashboard/abacus', 'cost'],
  // Flow runs sit under Agent Observability; the Flows module is Enterprise.
  ['/dashboard/tracing/flows', 'flows'],
];

/** The enterprise module that owns a dashboard page, if any (the service with `enterpriseModule` it lives under). */
export function enterpriseModuleForPath(pathname: string): string | undefined {
  const under = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);
  // A page that sits outside its module's service href is checked before the service it sits in.
  const own = ENTERPRISE_PAGES_OUTSIDE_SERVICE.find(([prefix]) => under(prefix))?.[1];
  if (own) return own;
  return DASHBOARD_SERVICE_DEFINITIONS.find((s) => s.enterpriseModule && under(s.href))?.enterpriseModule;
}

/**
 * Whether the page of this module shows the package upsell when the license package leaves the module out
 * (`enterpriseModuleForPath`), instead of loading into a row of 402s. A module without one (`hiddenUntilLicensed`)
 * gates its own pages ("not found" until licensed).
 */
export function hasPackageUpsellPage(module: string): boolean {
  // An entry marked `hiddenUntilLicensed` (a module sold separately, such as Apps) has no upsell: it appears once licensed.
  return (
    DASHBOARD_SERVICE_DEFINITIONS.some((s) => s.enterpriseModule === module && !s.hiddenUntilLicensed) ||
    ENTERPRISE_PAGES_OUTSIDE_SERVICE.some(([, owner]) => owner === module)
  );
}

/**
 * The services the menus leave out, from `getDisabledServices` (what the API gate refuses). Everything the
 * environment switched off goes, and so does a service off through a service it requires. A module the license
 * package alone leaves out stays when its page is the package upsell (portals, connectors, sandbox, …): that is
 * the way to learn the package could include it. Any other service the license leaves out goes, as the API
 * answers it with a 402 only.
 */
export function servicesLeftOutOfMenu(
  off: Iterable<{ service: string; source: 'env' | 'license'; via?: string }>,
): string[] {
  return [...off]
    .filter((entry) => entry.source === 'env' || entry.via !== undefined || !hasPackageUpsellPage(entry.service))
    .map((entry) => entry.service);
}

/** Lookup by service id. */
export function findDashboardService(
  id: string,
): DashboardServiceDefinition | undefined {
  return DASHBOARD_SERVICE_DEFINITIONS.find((s) => s.id === id);
}
