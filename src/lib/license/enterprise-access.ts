/**
 * Package module API access guard (runtime gate, layer 2).
 *
 * Maps an incoming API path to the package module that owns it (the modules a
 * license package must name, see `isPackageModule`) and decides whether the
 * caller's license package includes it. This lives in the COMMUNITY core on
 * purpose, so a single place enforces per-tenant licensing in BOTH editions.
 *
 * In the community edition the module routes do not exist (they were
 * extracted), so this guard is effectively a no-op there — the routes 404
 * before any handler runs. In the enterprise edition it turns a tenant whose
 * package leaves the module out into a clean 402, instead of serving it.
 *
 * Adding a module = add ONE entry to ENTERPRISE_API_RULES (the name predates
 * packages; the modules are no longer tied to an Enterprise license type).
 */
import { modulePackageUpgradeMessage } from './packageMessages';

export interface EnterpriseApiRule {
  /** Enterprise module id (matches platform-services.json `enterpriseModule`). */
  module: string;
  /** Path prefixes (under `/api`) that belong to this module's admin surface. */
  prefixes: string[];
  /**
   * Sub-paths that must stay reachable WITHOUT an enterprise license — e.g.
   * machine-to-machine / self-serve endpoints. (Most are already public or
   * self-auth and never reach this guard; listed here as defence-in-depth.)
   */
  exemptPrefixes?: string[];
  /**
   * True when this module only makes sense on a self-hosted (onprem)
   * deployment — e.g. LDAP, which requires the SERVER itself to reach an
   * arbitrary customer-network directory. Unlike OIDC/SSO (a browser-redirect
   * flow with no server-to-customer-network connection), letting a SaaS
   * backend dial an admin-supplied host:port is an SSRF-shaped risk, so the
   * module is blocked outright rather than merely license-gated on SaaS.
   * Cluster administration is onprem-only too: the nodes it manages are the
   * operator's own processes, which a hosted tenant does not run.
   */
  requiresOnPrem?: boolean;
}

/**
 * Source of truth for which session/admin API surface is enterprise-gated.
 * Keep prefixes coarse — every gpu-pool / gpu-terminal route lives under
 * `/api/device-center/`, every cluster admin route under `/api/cluster/`, etc.
 */
export const ENTERPRISE_API_RULES: EnterpriseApiRule[] = [
  {
    // Personal-device models (people's own Macs serve Model Hub models): the admin API. Sold separately (see
    // OPT_IN_SERVICES). The device's own routes are portal-host native routes (/api/portal-host/native/device/),
    // which check the licence in-handler.
    module: 'device-models',
    prefixes: ['/api/device-models/'],
  },
  {
    module: 'device-center',
    prefixes: ['/api/device-center/'],
    // installer.sh + agent-bundle are public (handled in plugin.ts), agents
    // self-auth under /api/device-center/agent/ (and the pre-rename /api/gpu/agent/). Belt-and-suspenders:
    exemptPrefixes: ['/api/device-center/installer.sh', '/api/device-center/agent-bundle/', '/api/device-center/agent/'],
  },
  {
    module: 'sandbox',
    prefixes: ['/api/sandbox/'],
    exemptPrefixes: ['/api/sandbox/agent/'],
  },
  {
    // Cluster administration (node registry + per-instance node assignment).
    // Onprem-only (404 on SaaS) — see `requiresOnPrem`'s doc comment;
    // instanceAssignmentStore applies the matching check at run time.
    module: 'cluster',
    prefixes: ['/api/cluster/'],
    requiresOnPrem: true,
  },
  {
    module: 'prompt-optimizer',
    prefixes: ['/api/prompt-optimizer/'],
  },
  {
    // LDAP directory integration: the admin CONFIG surface is enterprise-gated.
    // The login path itself is /auth/login (not under /api/ldap), so it is never
    // gated here — authentication must work to issue a session. A non-enterprise
    // tenant therefore cannot configure LDAP (402), and with no config the
    // external-auth seam simply skips to local password. Also onprem-only (404
    // on SaaS) — see `requiresOnPrem`'s doc comment; `ldapAuthenticator` applies
    // the matching check at login time, since that path isn't under `/api/ldap/`.
    module: 'ldap',
    prefixes: ['/api/ldap/'],
    requiresOnPrem: true,
  },
  {
    // OIDC single sign-on: same shape as LDAP above. The admin CONFIG/TEST
    // surface is enterprise-gated; the actual login flow lives under
    // /api/auth/sso/ (not /api/sso/), so it is never gated here and always
    // works. A non-enterprise tenant cannot configure SSO (402); a stored but
    // now-unlicensed connection is skipped in-handler (defense in depth).
    module: 'sso',
    prefixes: ['/api/sso/config', '/api/sso/test', '/api/sso/provisioning'],
  },
  {
    // Realtime voice/chat: admin model CRUD under /api/realtime, client session
    // surface under /api/client/v1/realtime. The websocket upgrade itself is
    // public (auth handled in-handler), so it never reaches this guard; the
    // HTTP CRUD + REST endpoints are gated here.
    module: 'realtime',
    prefixes: ['/api/realtime/', '/api/client/v1/realtime/'],
  },
  {
    // Usage reports powering the overview dashboard's service-report cards.
    module: 'reports',
    prefixes: ['/api/reports/'],
  },
  // NOTE: there is deliberately NO rule for the guardrail hook plane. The
  // whole enforcement surface — hooks, tool policy, webhook checks, streaming
  // gates — is COMMUNITY, so a FREE tenant must reach it. Re-adding an entry
  // for `/api/guardrails/` would 402 every free tenant on
  // functionality they are entitled to; RBAC (the `guardrails` service) is the
  // only gate that applies.
  {
    // Cost & Optimization: spend attribution, the deterministic analysis
    // workbench, automated prescriptions, the pricing catalog and reports.
    // `/api/prescriptions` is a separate prefix but the same product module —
    // RBAC already maps it to the `cost` service.
    module: 'cost',
    prefixes: ['/api/cost/', '/api/prescriptions'],
  },
  {
    // Abacus cost intelligence: what-if repricing + optimization recommendations.
    module: 'abacus',
    prefixes: ['/api/abacus/'],
  },
  {
    // MCP Hubs: curated MCP-server catalogs published as a discovery API.
    // Gates the admin CRUD + the token discovery surface. The public surface
    // (/api/public/mcp/hubs/) never reaches this guard — the plugin checks
    // the owning tenant's license in-handler.
    module: 'mcp-hub',
    prefixes: ['/api/mcp/hubs', '/api/client/v1/mcp/hubs'],
  },
  {
    // AI App Gateway: the control plane for coding agents (Claude Code, Codex,
    // Copilot, Cursor). Only the FIRST prefix is actually enforced here — the
    // admin CRUD surface is a cookie-session path, so it reaches the guard in
    // plugin.ts. The other two are listed for discoverability and
    // defence-in-depth but are NEVER evaluated: the onRequest hook returns for
    // `/api/client/*` (bearer branch) and for `/api/appgw/*` (contributed to
    // enterprisePublicApiPrefixes by the overlay) before the guard runs. Those
    // two surfaces check the license in-handler instead — see the overlay's
    // aiAppGateway/licenseGuard.ts, modelled on public-mcp-hubs.ts.
    module: 'ai-app-gateway',
    prefixes: ['/api/ai-app-gateway/', '/api/client/v1/ai-app-gateway/', '/api/appgw/'],
  },
  {
    // Portals: curated chat pages that expose selected agents to end users.
    // Gates the ADMIN CRUD (/api/portals) and the END-USER runtime
    // (/api/portal/:key/...). The bare collection path '/api/portals' is
    // covered by the trailing-slash rule (see matchesRulePrefix); the runtime
    // prefix is singular ('/api/portal/'), so it needs its own entry. The
    // runtime still re-checks the portal access list in-handler.
    module: 'portals',
    prefixes: ['/api/portals/', '/api/portal/'],
  },
  {
    // Agent Channels: connect agents to Slack and Microsoft Teams. Gates the admin API (/api/channels). The public
    // Teams webhook (/api/public/channels) is a public API prefix and checks the license in-handler.
    module: 'channels',
    prefixes: ['/api/channels/'],
  },
  {
    // Connectors: connections to external systems, their organization accounts and the tools they manage.
    // Gates the admin API (/api/connectors), the OAuth callback included.
    module: 'connectors',
    prefixes: ['/api/connectors/'],
  },
  {
    // Entity Health: the health scoreboard of agents, models, knowledge bases, MCP servers and tools,
    // its detail series and the health digests. The trailing slash also gates the bare collection path.
    module: 'health',
    prefixes: ['/api/entity-health/'],
  },
  {
    // Flows: visual flows, FlowBase agents and flows as agent tools. Gates the admin API (/api/flows). The client
    // prefix is listed for discoverability: bearer routes never reach this guard, so the client handlers check the
    // license themselves.
    module: 'flows',
    prefixes: ['/api/flows/', '/api/client/v1/flows/'],
  },
  {
    // Session rooms: an agent's sessions shared by scope, messages written into a session while its agent works,
    // the people of a session. Sold separately: on only when the license names it (see OPT_IN_SERVICES). Gates the
    // rooms admin API (/api/agent-rooms); the agent runtime asks the module, which checks the license itself.
    module: 'agent-rooms',
    prefixes: ['/api/agent-rooms/'],
    // Whether the module is on for the caller's workspace: answered (true / false) instead of refused, so the agent
    // screens can leave the room parts out without a 402 on every page. The waiting messages of a person's own
    // conversation (`/conversations/`) are not part of the module: those routes check what they need themselves.
    exemptPrefixes: ['/api/agent-rooms/status', '/api/agent-rooms/conversations/'],
  },
  {
    // Canvases: documents, code, HTML pages and SVG images an agent writes next to the chat, edited and versioned by
    // the person in a portal. A package module: on when the license package names it (or an ENTERPRISE license without
    // an allow list keeps it), and the environment can switch it off. Not behind this guard: the console's
    // /api/canvas/status answers for a workspace without canvases too, the portal's canvas routes are portal runtime
    // routes, and the agent runtime asks the module, which checks the service itself.
    module: 'canvas',
    prefixes: [],
  },
  {
    // Cowork: a person's own Mac runs file and shell tools for the agents they talk to (the agent runs on the server, the
    // Mac only executes the call over its Device Center connection). Sold separately: on only when the license names it
    // (see OPT_IN_SERVICES), since it reaches people's computers. Gates the console API (/api/cowork); the agent runtime
    // asks the module, which checks the service itself.
    module: 'cowork',
    prefixes: ['/api/cowork/'],
    // Whether Cowork is on for the caller's workspace: answered (available or why not) instead of refused, so the agent
    // screens can show the Cowork section, or say why it is locked, without a 402 on every page.
    exemptPrefixes: ['/api/cowork/status'],
  },
  {
    // Governance: AI use across the company in one place. It monitors only: findings, pending work, agents, MCP
    // servers and rules from the platform's own signals, AI App Gateway and the vendor compliance APIs. Sold
    // separately: on only when the license names it (see OPT_IN_SERVICES); the source scheduler asks the same licence
    // check, so a workspace without it pulls nothing. Gates the console API (/api/governance); the trailing slash also
    // gates the bare collection path.
    module: 'governance',
    prefixes: ['/api/governance/'],
  },
  {
    // Personal agents: the people of a portal make their own agents there (and may ask the workspace to publish one).
    // Sold separately: on only when the license names it (see OPT_IN_SERVICES). No console route of its own: the
    // portal's personal routes and the portal settings check the service themselves.
    module: 'personal-agents',
    prefixes: [],
  },
  {
    // The Mac app: a person signs in to their portals from the native Mac app. Sold separately: on only when the
    // license names it (see OPT_IN_SERVICES); without it the app signs nobody in and an app that is signed in already stops
    // working. No console route of its own: the native sign-in routes (/api/portal-host/native/) and the device bearer
    // check the service themselves (portals/lib/native/appLicence.ts).
    module: 'mac-app',
    prefixes: [],
  },
  {
    // The iPhone and iPad app: the same, for the native iOS/iPadOS app.
    module: 'ios-app',
    prefixes: [],
  },
  {
    // Cognipeer Tunnel, the AI App Gateway's device agent. Opened to chosen workspaces only: on only when the
    // license names it (see OPT_IN_SERVICES). Its routes carry the gateway key or id in the middle of the path (the data
    // plane's /device/v1/*, the admin device routes) or sit on the public native prefix (enrolment), so the handlers and
    // the tunnel's sign-in check the service themselves.
    module: 'device-agent',
    prefixes: [],
  },
  {
    // Apps: ready-made solutions a workspace adds to a project (agents, a screen, a link), built in or uploaded by the
    // workspace. Sold separately: on only when the license names `apps` (see OPT_IN_SERVICES); a licensed app also needs
    // its own grant `apps.<app id>` (src/lib/license/appGrants.ts), which the module checks itself.
    module: 'apps',
    prefixes: ['/api/apps/'],
  },
];

export interface EnterpriseDenial {
  status: number;
  body: {
    error: string;
    message: string;
    code: 'module_not_licensed' | 'module_requires_on_prem';
    module: string;
  } & ({ requiresEnterprise: true } | { requiresOnPrem: true });
}

/**
 * A '/api/foo/' prefix also covers the bare collection path '/api/foo'
 * (list/create routes): matching on the trailing slash alone left those
 * enterprise routes ungated for non-enterprise tenants.
 */
function matchesRulePrefix(pathname: string, prefix: string): boolean {
  return pathname.startsWith(prefix) || (prefix.endsWith('/') && pathname === prefix.slice(0, -1));
}

function getEnterpriseRuleForPath(pathname: string): EnterpriseApiRule | null {
  for (const rule of ENTERPRISE_API_RULES) {
    if (rule.exemptPrefixes?.some((p) => pathname.startsWith(p))) {
      continue;
    }
    if (rule.prefixes.some((p) => matchesRulePrefix(pathname, p))) {
      return rule;
    }
  }
  return null;
}

/** Returns the enterprise module owning `pathname`, or null if not gated. */
export function getEnterpriseModuleForPath(pathname: string): string | null {
  return getEnterpriseRuleForPath(pathname)?.module ?? null;
}

/**
 * The per-request decision. Returns a denial when the path is gated and
 * either (a) the deployment mode doesn't match the module's `requiresOnPrem`
 * requirement, or (b) the tenant's license package does not include the
 * module (`moduleLicensed`, see `isTenantModuleLicensed`); returns null when
 * the request may proceed.
 *
 * Always enforced. In the community edition the gated routes do not exist
 * (404 before this guard), so this only ever bites in the enterprise edition,
 * where a tenant gets the modules its license package names.
 *
 * `requiresEnterprise` in the 402 body is a wire flag the dashboard reads as
 * "not included in the license package"; it says nothing about a license type.
 */
export function checkEnterpriseApiAccess(
  pathname: string,
  moduleLicensed: boolean,
  isOnPrem?: boolean,
): EnterpriseDenial | null {
  const rule = getEnterpriseRuleForPath(pathname);
  if (!rule) {
    return null;
  }
  if (rule.requiresOnPrem && !isOnPrem) {
    return {
      status: 404,
      body: {
        error: 'Not Found',
        message: `The "${rule.module}" module is only available on a self-hosted (on-premises) deployment.`,
        code: 'module_requires_on_prem',
        module: rule.module,
        requiresOnPrem: true,
      },
    };
  }
  if (moduleLicensed) {
    return null;
  }
  return {
    status: 402,
    body: {
      error: 'Payment Required',
      message: modulePackageUpgradeMessage(rule.module),
      code: 'module_not_licensed',
      module: rule.module,
      requiresEnterprise: true,
    },
  };
}
