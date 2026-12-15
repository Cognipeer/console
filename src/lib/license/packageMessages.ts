/**
 * The words a person reads when a feature cannot be used, in ONE place (server side, English).
 *
 * A license is a package: a feature the workspace's package does not include is offered to console
 * users as a package upgrade, never as "an Enterprise license". A feature this installation does not
 * have at all (the module is not part of this build) is not an upgrade: it gets a neutral text. Portal
 * end users get neither: `END_USER_UNAVAILABLE_MESSAGE`.
 *
 * Only the human text lives here. Error codes, reasons (`license_required`, `not_enterprise_build`),
 * HTTP statuses and response field names (`requiresEnterprise`, `module`, …) are machine contracts and
 * stay where they are. The console shows the same sentences in the reader's language from the
 * `packageUpgrade` messages (`src/lib/i18n/messages/packageUpgrade.*.ts`) and `PackageUpgradeNotice`.
 *
 * Dependency-free: the community edition and every module import it.
 */

/** Product names of the package modules (the module ids of the license `services` allow list). */
export const PACKAGE_FEATURE_LABELS: Readonly<Record<string, string>> = {
  'device-center': 'Device Center',
  sandbox: 'Sandbox',
  cluster: 'Cluster (multi-node)',
  'prompt-optimizer': 'Prompt Optimizer',
  realtime: 'Realtime',
  reports: 'Service Reports',
  'ai-app-gateway': 'AI App Gateway',
  sso: 'Single Sign-On (OIDC)',
  ldap: 'LDAP Directory',
  portals: 'Portals',
  channels: 'Channels',
  connectors: 'Connectors',
  health: 'Entity Health',
  flows: 'Flows',
  cost: 'Cost & Optimization',
  'data-retention': 'Data Retention',
  'mcp-hub': 'MCP Hubs',
  abacus: 'Abacus',
  'agent-rooms': 'Session Rooms',
  'device-models': 'Personal Devices',
  canvas: 'Canvas',
  cowork: 'Cowork',
  governance: 'Governance',
  'personal-agents': 'Personal agents',
  'mac-app': 'Mac app',
  'ios-app': 'iPhone and iPad app',
  'device-agent': 'Cognipeer Tunnel',
  apps: 'Apps',
};

/** Sub-features named in messages (mid-sentence, so lower case). */
export const PERSISTENT_SANDBOX = 'persistent sandbox execution';

/** The product name of a package module; an unknown id is shown as it is. */
export function packageFeatureLabel(module: string): string {
  return PACKAGE_FEATURE_LABELS[module] ?? module;
}

/** The second sentence of every package-upgrade message. */
export const PACKAGE_UPGRADE_HINT = 'Upgrade your package to use it.';

/**
 * The feature is not in the workspace's package: "Your package doesn't include Channels. Upgrade your
 * package to use it." Without a feature: "This feature isn't included in your package. …".
 * `feature` is a product name ("persistent sandbox execution"), not a module id: pass a module id
 * through `packageFeatureLabel` first (or use `modulePackageUpgradeMessage`).
 */
export function packageUpgradeMessage(feature?: string): string {
  return feature
    ? `Your package doesn't include ${feature}. ${PACKAGE_UPGRADE_HINT}`
    : `This feature isn't included in your package. ${PACKAGE_UPGRADE_HINT}`;
}

/** `packageUpgradeMessage` for a package module id ("channels" → "Channels"). */
export function modulePackageUpgradeMessage(module: string): string {
  return packageUpgradeMessage(packageFeatureLabel(module));
}

/**
 * What an END USER reads (the portal, its native app, its embed): end users never use the console and
 * cannot change the package, so they are not offered an upgrade or a console link, only whom to ask.
 * The same text whether the feature is not in the package, switched off, or not in this installation.
 */
export const END_USER_UNAVAILABLE_MESSAGE = 'This feature isn\'t available right now. Please contact your administrator.';

/**
 * The feature is not part of this installation at all (the module is not in this build): neutral, no
 * upgrade offered. "This installation doesn't include Flows." / "This feature isn't available in this
 * installation."
 */
export function notInInstallationMessage(feature?: string): string {
  return feature
    ? `This installation doesn't include ${feature}.`
    : 'This feature isn\'t available in this installation.';
}
