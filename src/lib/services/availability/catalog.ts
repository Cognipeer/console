/**
 * The services an operator can switch off — for the whole deployment through the
 * environment, or for one tenant through its license — and what each one needs
 * in order to work.
 *
 * A service id is a permission service (`RBAC_SERVICE_DEFINITIONS`, the same id
 * every route declares in `config.authz`) or an enterprise module
 * (`ENTERPRISE_API_RULES`, for modules such as `mcp-hub` that share a permission
 * service with something an operator may want to keep on). A permission service
 * that kept its pre-rename id (Device Center's 'gpu-fleet') counts as the service
 * it names now (`canonicalServiceId`), never as a second one.
 */

import { RBAC_SERVICE_DEFINITIONS } from '@/lib/security/rbac';
import { ENTERPRISE_API_RULES } from '@/lib/license/enterprise-access';
import { canonicalServiceId } from '@/lib/services/legacyServiceIds';

/**
 * The administration surface. Switching any of these off would leave nobody able
 * to sign in, manage access or read the license, so neither the environment nor
 * a license can turn them off.
 */
export const ALWAYS_ON_SERVICES: readonly string[] = [
  'tokens',
  'members',
  'projects',
  'providers',
  'config',
  'license',
  'audit',
  'iam',
  'resources',
  // Support must be able to see why a module is off, whatever the license or the environment says.
  'diagnostics',
  // Where MCP servers and connectors get their OAuth clients: configuration, like providers.
  'oauth-apps',
];

/**
 * A service that cannot do its work while another one is off is off with it.
 * Only hard needs are listed: an agent that merely USES a knowledge engine as a
 * tool keeps running without it (that binding is dropped), so `agents` does not
 * require `rag`.
 */
export const SERVICE_REQUIRES: Readonly<Record<string, readonly string[]>> = {
  agents: ['models'],
  rag: ['models', 'vector'],
  memory: ['vector'],
  portals: ['agents'],
  channels: ['agents'],
  connectors: ['tools'],
  realtime: ['models'],
  'agent-rooms': ['agents'],
  'device-models': ['models', 'portals'],
  canvas: ['agents'],
  // The agents are the ones that use a person's Mac, and people reach those agents in a portal.
  cowork: ['agents', 'portals'],
  // People make their own agents in a portal.
  'personal-agents': ['agents', 'portals'],
  // The native apps are portal clients: a person signs in to their portals there.
  'mac-app': ['portals'],
  'ios-app': ['portals'],
  evaluations: ['models'],
  redteam: ['models'],
  analysis: ['models'],
  'prompt-optimizer': ['models'],
  'ai-app-gateway': ['models'],
  // Cognipeer Tunnel sends a computer's AI traffic to an AI App Gateway, and its person signs in like a portal app.
  'device-agent': ['ai-app-gateway', 'portals'],
  'governance-content': ['governance'],
};

/**
 * A permission service that is part of another service's license: an allow list (of a license or of the environment)
 * that names the parent covers it, and it is off with its parent (SERVICE_REQUIRES). Named in a deny list, or in the
 * environment's disabled list, it is off on its own. Who may use it is still its own permission.
 */
export const LICENSED_WITH: Readonly<Record<string, string>> = {
  // Reading the conversations Governance keeps: a permission of its own, part of Governance.
  'governance-content': 'governance',
};

let knownServices: ReadonlySet<string> | null = null;

function allKnownServices(): ReadonlySet<string> {
  if (!knownServices) {
    knownServices = new Set([
      ...RBAC_SERVICE_DEFINITIONS.map((definition) => canonicalServiceId(definition.id)),
      ...ENTERPRISE_API_RULES.map((rule) => rule.module),
    ]);
  }
  return knownServices;
}

export function isKnownService(service: string): boolean {
  return allKnownServices().has(service);
}

export function isAlwaysOnService(service: string): boolean {
  return ALWAYS_ON_SERVICES.includes(service);
}

/**
 * Modules sold separately. Unlike every other service they are OFF unless a license names them in `services.allow`:
 * a license without the claim (every license issued before the module existed), a deny-only claim and the free tier
 * do not get them. The environment can still switch them off, never on.
 */
export const OPT_IN_SERVICES: readonly string[] = [
  'agent-rooms', 'device-models', 'cowork', 'personal-agents', 'mac-app', 'ios-app', 'device-agent',
  // The Apps menu: on when the license names `apps`; single licensed apps are granted as `apps.<app id>`
  // (src/lib/license/appGrants.ts).
  'apps',
  // Governance: opened to chosen workspaces first, so a license without an allow list (an ENTERPRISE one issued before
  // packages) does not get it, nor its background source pulls.
  'governance',
];

export function isOptInService(service: string): boolean {
  return OPT_IN_SERVICES.includes(service);
}

let packageModules: ReadonlySet<string> | null = null;

/**
 * Package modules: the modules a license package must name (`ENTERPRISE_API_RULES`, e.g. portals, flows, mcp-hub,
 * connectors, sandbox). A license's `services.allow` decides them, whatever its type: a module the list names is on,
 * one it leaves out is off. A license without an allow list gets none of them, except an ENTERPRISE license issued
 * before packages existed, which keeps every one (opt-in modules aside). See `licenseServiceInput`.
 */
export function isPackageModule(service: string): boolean {
  if (!packageModules) packageModules = new Set(ENTERPRISE_API_RULES.map((rule) => rule.module));
  return packageModules.has(service);
}

/** Names for the enterprise modules that are not permission services (those carry their own label). */
const MODULE_LABELS: Readonly<Record<string, string>> = {
  health: 'Entity Health',
  'mcp-hub': 'MCP Hub catalogs',
  'prompt-optimizer': 'Prompt Optimizer',
  'agent-rooms': 'Session Rooms',
  'device-models': 'Personal Devices',
  canvas: 'Canvas',
  cowork: 'Cowork',
  'personal-agents': 'Personal agents',
  'mac-app': 'Mac app',
  'ios-app': 'iPhone and iPad app',
  'device-agent': 'Cognipeer Tunnel',
  apps: 'Apps',
};

export function serviceLabel(service: string): string {
  const id = canonicalServiceId(service);
  const definition = RBAC_SERVICE_DEFINITIONS.find((candidate) => canonicalServiceId(candidate.id) === id);
  return definition?.label ?? MODULE_LABELS[id] ?? service;
}

/** Every service a switch can turn off, sorted. */
export function listSwitchableServices(): string[] {
  return [...allKnownServices()].filter((service) => !isAlwaysOnService(service)).sort();
}
