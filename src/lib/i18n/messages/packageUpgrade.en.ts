/**
 * The `packageUpgrade` namespace: what a person reads when a feature cannot be used. A license is a
 * package, so a feature the workspace's package does not include is offered as a package upgrade (never
 * as "an Enterprise license"); a feature this installation does not have at all gets the neutral
 * `notInInstallation` text. Shown by `PackageUpgradeNotice` and `usePackageUpgradeText`
 * (src/components/license/PackageUpgradeNotice.tsx); the server's English sentences are in
 * src/lib/license/packageMessages.ts. packageUpgrade.tr.ts must keep the same keys.
 */

export const packageUpgradeEn = {
  eyebrow: 'Your package',
  /** The feature is known. `{feature}` is one of `features` below, or a phrase the screen passes. */
  title: 'Your package doesn\'t include {feature}',
  titleGeneric: 'This feature isn\'t included in your package',
  body: 'Upgrade your package to use it.',
  message: 'Your package doesn\'t include {feature}. Upgrade your package to use it.',
  messageGeneric: 'This feature isn\'t included in your package. Upgrade your package to use it.',
  /** A short badge or tooltip label. */
  short: 'Not in your package',
  action: 'View license',
  notInInstallation: {
    eyebrow: 'Not available',
    title: 'This installation doesn\'t include {feature}',
    titleGeneric: 'This feature isn\'t available in this installation',
    message: 'This installation doesn\'t include {feature}.',
    messageGeneric: 'This feature isn\'t available in this installation.',
    short: 'Not in this installation',
  },
  /** Product names of the package modules, by module id. */
  features: {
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
    analytics: 'Analytics',
    persistentSandbox: 'persistent sandbox execution',
    alertModes: 'baseline and SLO burn conditions',
  },
};
