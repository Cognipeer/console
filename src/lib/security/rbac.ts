export const SERVICE_PERMISSION_LEVELS = ['none', 'read', 'write', 'admin'] as const;

export type ServicePermissionLevel = typeof SERVICE_PERMISSION_LEVELS[number];

export type PermissionService =
  | 'models'
  | 'prompts'
  | 'vector'
  | 'memory'
  | 'files'
  | 'rag'
  | 'reranker'
  | 'agents'
  | 'config'
  | 'tracing'
  | 'inference-monitoring'
  | 'guardrails'
  | 'evaluations'
  | 'redteam'
  | 'analysis'
  | 'pii'
  | 'mcp'
  | 'tools'
  | 'connectors'
  | 'sandbox'
  | 'abacus'
  | 'browser'
  | 'crawler'
  | 'websearch'
  | 'ocr'
  | 'alerts'
  | 'cost'
  | 'automations'
  | 'members'
  | 'projects'
  | 'providers'
  | 'tokens'
  | 'license'
  | 'audit'
  | 'realtime'
  // Device Center. The IAM id stays 'gpu-fleet' from before the rename: Cedar actions (`gpu-fleet.write` …), Service
  // entities, `resource.service`, role permissions and token scopes are stored with it. Only the label changed.
  | 'gpu-fleet'
  | 'device-models'
  | 'ai-app-gateway'
  | 'governance'
  | 'governance-content'
  | 'cluster'
  | 'sso'
  | 'ldap'
  | 'portals'
  | 'channels'
  | 'resources'
  | 'iam'
  | 'webhooks'
  | 'flows'
  | 'reports'
  | 'diagnostics'
  | 'oauth-apps';

/**
 * Tenant-wide roles.
 * project_admin is kept for backward compatibility with existing records.
 * New code should use IUserProject.role for project-level role assignment.
 */
export type UserRole = 'owner' | 'admin' | 'project_admin' | 'user' | 'portal_user';

/** Project-scoped role stored on IUserProject. */
export type ProjectRole = 'project_admin' | 'member';

export interface RbacProjectLike {
  role: ProjectRole;
  servicePermissions?: UserServicePermissions | null;
}

export type UserServicePermissions = Partial<Record<PermissionService, ServicePermissionLevel>>;

export interface RbacUserLike {
  role?: UserRole | string;
  servicePermissions?: UserServicePermissions | null;
}

export interface RbacServiceDefinition {
  id: PermissionService;
  label: string;
  description: string;
  category: 'build' | 'data' | 'operate' | 'admin';
  adminService?: boolean;
  /**
   * What an ordinary member (`user` / `project_admin` role) holds on this service
   * when nobody granted anything explicitly. Unset means `write`, the long-standing
   * default. `read` lets members see the service without being able to change it:
   * mutations still need `write` (unlike `adminService`, which needs `admin`), which a
   * user grant, a group grant, a project override or a policy supplies. Owners and
   * admins always hold `admin`; `portal_user` always holds `none`.
   */
  defaultMemberLevel?: 'none' | 'read';
  /**
   * The service is retired and survives only so persisted grants naming it stay
   * readable. It must keep resolving through `getServiceDefinition` (otherwise
   * the fallback silently hands out the `models` definition), but a permission
   * matrix should not offer it as something new to grant — filter on this flag
   * rather than on the id, so the next retirement needs no UI change.
   */
  deprecated?: boolean;
}

export const RBAC_SERVICE_DEFINITIONS: RbacServiceDefinition[] = [
  { id: 'models', label: 'Model Hub', description: 'Models, providers and inference setup.', category: 'build' },
  { id: 'prompts', label: 'Prompt Studio', description: 'Prompt templates and versions.', category: 'build' },
  { id: 'agents', label: 'Agents', description: 'AI agents and agent versions.', category: 'build' },
  // Visual, versioned flows that drive an agent (FlowBase agents), run as agent tools or on their own. Members
  // see them by default; building and running needs write, publishing/deleting/importing from Studio needs admin.
  { id: 'flows', label: 'Flows', description: 'Visual flows: build, publish, run and review runs. Used by FlowBase agents and as agent tools.', category: 'build', defaultMemberLevel: 'read' },
  { id: 'mcp', label: 'MCP Hub', description: 'MCP server configuration, proxy APIs, monitoring and audit.', category: 'build' },
  { id: 'tools', label: 'Agent Tools', description: 'Tool definitions used by agents (managed under the Agents module).', category: 'build' },
  // Enterprise module. Connections to external systems (an organization account per connector) and the tools they manage.
  { id: 'connectors', label: 'Connectors', description: 'Connections to external systems such as GitHub: organization accounts, OAuth apps and the tools they manage.', category: 'build' },
  { id: 'vector', label: 'Knowledge Index', description: 'Vector providers, indexes and vector operations.', category: 'data' },
  { id: 'memory', label: 'Agent Memory', description: 'Memory stores and memory items.', category: 'data' },
  { id: 'files', label: 'Document Store', description: 'File buckets and file objects.', category: 'data' },
  { id: 'rag', label: 'Knowledge Engine', description: 'Knowledge Engine modules, documents and chunks.', category: 'data' },
  { id: 'reranker', label: 'Reranker', description: 'Reranker services and run logs.', category: 'data' },
  { id: 'realtime', label: 'Realtime', description: 'Realtime models, live sessions and telephony bridges.', category: 'build' },
  { id: 'tracing', label: 'Agent Observability', description: 'Tracing sessions, threads and events.', category: 'operate' },
  { id: 'inference-monitoring', label: 'Model Monitoring', description: 'Inference servers and metrics.', category: 'operate' },
  // Covers the whole hook plane, not just the policy list: input/output checks,
  // streaming gates AND tool-execution policy.
  { id: 'guardrails', label: 'Guardrail', description: 'Guardrail policies, hook bindings, tool-execution policy and evaluation logs.', category: 'operate' },
  { id: 'evaluations', label: 'Evaluations', description: 'Offline agent/model evaluation: targets, datasets, suites and runs.', category: 'operate' },
  { id: 'redteam', label: 'Red Team', description: 'Adversarial agent/model testing: probes, campaigns and vulnerability scans.', category: 'operate' },
  { id: 'analysis', label: 'Conversation Analysis', description: 'Conversation field extraction, quality judging and accuracy scoring.', category: 'operate' },
  { id: 'pii', label: 'PII Service', description: 'PII detection, redaction and masking policies.', category: 'operate' },
  { id: 'browser', label: 'Browsers', description: 'Managed browser profiles and sessions.', category: 'operate' },
  { id: 'crawler', label: 'Crawler', description: 'Web crawlers that ingest markdown into knowledge engines.', category: 'data' },
  { id: 'websearch', label: 'Web Search', description: 'Web search providers (Bing, Brave, Serper, Tavily, SearxNG, DuckDuckGo) and search APIs.', category: 'data' },
  { id: 'ocr', label: 'OCR Jobs', description: 'Batch OCR + extraction jobs over files and images.', category: 'data' },
  { id: 'alerts', label: 'Alerts & Incidents', description: 'Alert rules, history and incidents.', category: 'operate' },
  // Reports (enterprise): the summary and the reports over the usage, cost, quality and safety data of the services.
  // Members read them by default, and each report also needs read on the service its data comes from. The views across
  // all projects and the breakdowns that name people or API tokens are Admin actions (report.view_all_projects,
  // report.view_people), so only owners and administrators have them until a policy grants them.
  { id: 'reports', label: 'Reports', description: 'Usage, cost, quality and safety reports over the data of the services a person can read.', category: 'operate', defaultMemberLevel: 'read' },
  { id: 'cost', label: 'Cost Management', description: 'Spend attribution across models and agents, and reference pricing for observed (non-hub) models.', category: 'operate' },
  { id: 'automations', label: 'Automations', description: 'Operational schedulers, maintenance jobs and runtime controls.', category: 'admin', adminService: true },
  { id: 'projects', label: 'Projects', description: 'Project contexts and project-scoped access.', category: 'admin' },
  { id: 'tokens', label: 'API Tokens', description: 'User and project API tokens.', category: 'admin' },
  { id: 'members', label: 'Members', description: 'Tenant users, invitations and roles.', category: 'admin', adminService: true },
  { id: 'providers', label: 'Providers', description: 'Tenant-level provider credentials and integrations.', category: 'admin', adminService: true },
  { id: 'config', label: 'Config Management', description: 'Tenant configuration and secrets.', category: 'admin', adminService: true },
  { id: 'license', label: 'License', description: 'Offline license activation and limits.', category: 'admin', adminService: true },
  { id: 'audit', label: 'Audit Log', description: 'Security and administrative audit events.', category: 'admin', adminService: true },
  // Device Center: the id is the pre-rename 'gpu-fleet' on purpose (see PermissionService).
  { id: 'gpu-fleet', label: 'Device Center', description: 'GPU hosts, MIG slices, model deployments, and terminal access.', category: 'operate', adminService: true },
  { id: 'device-models', label: 'Personal Devices', description: "Models on people's own Macs: device models, devices and their settings.", category: 'operate', adminService: true },
  { id: 'sandbox', label: 'Sandbox', description: 'Isolated runtime sandboxes: runners, templates, instances, volumes, and terminal access.', category: 'operate', adminService: true },
  { id: 'abacus', label: 'Abacus', description: 'Cost intelligence: what-if repricing, model-switch recommendations and parity testing.', category: 'operate' },
  { id: 'cluster', label: 'Cluster', description: 'Multi-node cluster: node registry and per-instance assignment/orchestration.', category: 'admin', adminService: true },
  // Deliberately NOT adminService: a team lead must be able to read their own
  // department's gateway feed without holding tenant-admin.
  { id: 'ai-app-gateway', label: 'AI App Gateway', description: 'Coding-agent gateway instances: identity, observation, policy enforcement and session traces.', category: 'operate' },
  // Not adminService: a security analyst reads findings and pending work without holding tenant-admin.
  // defaultMemberLevel none: findings name people across the whole company, so members see nothing until granted.
  { id: 'governance', label: 'Governance', description: 'AI use across the company: findings, pending work, agents, MCP servers and rules from the platform, AI App Gateway and vendor compliance APIs.', category: 'operate', defaultMemberLevel: 'none' },
  // Apart from `governance` on purpose: reading Governance does not show what people wrote. adminService: only a
  // tenant admin, or someone granted it, reads the conversation content a connection keeps; every read is audited.
  { id: 'governance-content', label: 'Governance conversation content', description: 'The prompts, answers and tool input and output that Governance sources keep, where a connection keeps them. Every read is recorded in the audit log.', category: 'operate', adminService: true },
  { id: 'sso', label: 'Single Sign-On', description: 'OIDC single sign-on connection, attribute mapping and JIT provisioning.', category: 'admin', adminService: true },
  // adminService: a webhook is outbound network egress with a signing secret, so who manages
  // them is a tenant-admin decision, delegated like any other administration service (a person's
  // or a group's `webhooks` level in the Authorization center). The policy engine is the ONLY
  // authority: reading needs `read`, changing needs `admin`; nothing inside the webhook code
  // looks at a role.
  { id: 'webhooks', label: 'Webhooks', description: 'Outgoing webhook subscriptions for session, run, approval, budget and schedule events.', category: 'admin', adminService: true },
  { id: 'ldap', label: 'LDAP Directory', description: 'LDAP/Active Directory connection, group→role mapping and JIT provisioning.', category: 'admin', adminService: true },
  // Admin surface of the portal feature (create/edit portals, choose agents and
  // who may use them). adminService: configuring what employees can reach is a
  // tenant-admin decision. End-user portal ACCESS is not an RBAC service — see
  // the note on ROUTE_PREFIXES below.
  { id: 'portals', label: 'Portals', description: 'Chat portals that expose selected agents to chosen people, with their access lists and usage statistics.', category: 'admin', adminService: true },
  // Admin surface of Agent Channels (connect agents to Slack and Microsoft Teams). adminService:
  // choosing which agents answer in which workspace, and for whom, is a tenant-admin decision.
  // Who may talk to a deployed agent is decided by IAM (channel 'messaging'), not by this service.
  { id: 'channels', label: 'Channels', description: 'Connect agents to Slack and Microsoft Teams', category: 'admin', adminService: true },
  // Read-only, tenant-wide inventory across ALL projects (and tenant-wide rows).
  // adminService on purpose: it deliberately ignores the active project, so it
  // must not default to anyone below owner/admin.
  { id: 'resources', label: 'Resource Registry', description: 'Read-only inventory of every resource in the tenant across all projects. A grant is tenant-wide and cross-service: it lists every resource type and project regardless of the grantee\'s other permissions.', category: 'admin', adminService: true },
  // Authorization engine administration: custom access policies, the access check,
  // the audit of denials and policy changes, token rules and engine health.
  // adminService: changing how access is decided is a tenant-admin decision, so
  // it defaults to owner/admin only and every mutation needs admin.
  { id: 'iam', label: 'Authorization Engine', description: 'Custom access policies, the access check, denial and change history, token rules and engine health.', category: 'admin', adminService: true },
  // System diagnostics: how the installation is set up, whether its dependencies work, the support bundle.
  // adminService: it shows installation details (configuration with secrets masked, nodes, errors), so it defaults to
  // owner/admin only; a read grant lets a support engineer open it without being an admin.
  { id: 'diagnostics', label: 'Diagnostics', description: 'Installation health, configuration (secrets masked), module availability, background jobs, recent errors and the support bundle.', category: 'admin', adminService: true },
  // The workspace's OAuth client registrations and their shared connections. adminService: an app decides where the
  // workspace's tokens may be sent and holds a client secret.
  { id: 'oauth-apps', label: 'OAuth Apps', description: 'OAuth client registrations that MCP servers and connectors sign in with, and their shared connections.', category: 'admin', adminService: true },
];

const SERVICE_IDS = new Set<PermissionService>(RBAC_SERVICE_DEFINITIONS.map((service) => service.id));

const LEVEL_RANK: Record<ServicePermissionLevel, number> = {
  none: 0,
  read: 1,
  write: 2,
  admin: 3,
};

/**
 * Lower of two permission levels. Used to cap an API token's effective
 * permission at its own least-privilege scope: a scoped token can only ever
 * NARROW the access its owner has, never widen it.
 */
export function minPermission(
  a: ServicePermissionLevel,
  b: ServicePermissionLevel,
): ServicePermissionLevel {
  return LEVEL_RANK[a] <= LEVEL_RANK[b] ? a : b;
}

// NOTE (portals): only the ADMIN API '/api/portals' is mapped (service
// 'portals', adminService). The END-USER runtime '/api/portal/:key/...' is
// deliberately NOT mapped: portal users are ordinary tenant members without any
// console service permission, so they are authorised by the session hook plus
// the portal's own access list, which the handler enforces per request.
const ROUTE_PREFIXES: Array<{ prefix: string; service: PermissionService }> = [
  { prefix: '/api/client/v1/browser', service: 'browser' },
  { prefix: '/api/client/v1/flows', service: 'flows' },
  { prefix: '/api/client/v1/crawler', service: 'crawler' },
  { prefix: '/api/client/v1/websearch', service: 'websearch' },
  { prefix: '/api/client/v1/ocr-jobs', service: 'ocr' },
  // Single-shot OCR completion — same capability tier as ocr-jobs, just a
  // synchronous call instead of a batch job.
  { prefix: '/api/client/v1/ocr', service: 'ocr' },
  // Audio (STT/TTS) and image generation are additional model-invocation
  // dialects over the Model Hub, same tier as chat/embeddings below.
  { prefix: '/api/client/v1/audio', service: 'models' },
  { prefix: '/api/client/v1/images', service: 'models' },
  // Decisions (typed answers with probabilities) are served from a Model Hub
  // model, so they sit in the same tier as chat/embeddings.
  { prefix: '/api/client/v1/decisions', service: 'models' },
  { prefix: '/api/client/v1/automations', service: 'automations' },
  { prefix: '/api/client/v1/config', service: 'config' },
  { prefix: '/api/client/v1/files', service: 'files' },
  { prefix: '/api/client/v1/guardrails', service: 'guardrails' },
  { prefix: '/api/client/v1/moderations', service: 'guardrails' },
  { prefix: '/api/client/v1/evaluation', service: 'evaluations' },
  { prefix: '/api/client/v1/redteam', service: 'redteam' },
  { prefix: '/api/client/v1/pii', service: 'pii' },
  { prefix: '/api/client/v1/mcp', service: 'mcp' },
  { prefix: '/api/client/v1/sandbox', service: 'sandbox' },
  { prefix: '/api/client/v1/webhooks', service: 'webhooks' },
  { prefix: '/api/client/v1/ai-app-gateway', service: 'ai-app-gateway' },
  { prefix: '/api/client/v1/audit', service: 'audit' },
  { prefix: '/api/client/v1/monitoring', service: 'inference-monitoring' },
  { prefix: '/api/client/v1/analytics', service: 'models' },
  // Admin-surface management (token-authenticated). All require the token owner
  // to hold the service permission (providers/members/license are adminService →
  // owner/admin or an explicit scope grant); a scoped token further narrows it.
  { prefix: '/api/client/v1/providers', service: 'providers' },
  { prefix: '/api/client/v1/models', service: 'models' },
  { prefix: '/api/client/v1/projects', service: 'projects' },
  { prefix: '/api/client/v1/members', service: 'members' },
  // Programmatic (login-disabled) user + per-user token provisioning is a
  // member-management action — gate it identically to /client/v1/members.
  { prefix: '/api/client/v1/users', service: 'members' },
  { prefix: '/api/client/v1/license', service: 'license' },
  { prefix: '/api/client/v1/memory', service: 'memory' },
  { prefix: '/api/client/v1/prompts', service: 'prompts' },
  { prefix: '/api/client/v1/rag', service: 'rag' },
  { prefix: '/api/client/v1/rerank', service: 'reranker' },
  // `/rerankers` (list) does NOT start with `/rerank/` — it needs its own
  // entry. A prior comment in client-reranker.ts incorrectly assumed the
  // `/rerank` prefix above already covered it; it never matched.
  { prefix: '/api/client/v1/rerankers', service: 'reranker' },
  { prefix: '/api/client/v1/tracing', service: 'tracing' },
  { prefix: '/api/client/v1/traces', service: 'tracing' },
  { prefix: '/api/client/v1/vector', service: 'vector' },
  { prefix: '/api/client/v1/agents', service: 'agents' },
  // Inbound A2A (Agent2Agent) JSON-RPC surface drives the same agent-execution
  // path as /api/client/v1/agents — gate it identically so a token's 'agents'
  // scope (or lack of it) applies here too.
  { prefix: '/api/client/v1/a2a', service: 'agents' },
  { prefix: '/api/client/v1/batches', service: 'models' },
  { prefix: '/api/client/v1/spend', service: 'models' },
  { prefix: '/api/client/v1/budgets', service: 'models' },
  // /chat/completions and /responses also serve agents: their routes declare
  // `authz.serviceAnyOf(['models', 'agents'])` and the handler asks for the
  // service of the target it resolved (agent-invocation.ts authorizeInvocationTarget).
  { prefix: '/api/client/v1/chat', service: 'models' },
  // Anthropic Messages dialect over the same Model Hub — same permission as
  // chat/completions, because it is the same capability with a different wire.
  { prefix: '/api/client/v1/messages', service: 'models' },
  { prefix: '/api/client/v1/realtime', service: 'realtime' },
  { prefix: '/api/client/v1/responses', service: 'models' },
  { prefix: '/api/client/v1/embeddings', service: 'models' },
  { prefix: '/api/audit', service: 'audit' },
  // Central log retention: policy and purge are administration of the audit trail's own lifetime.
  { prefix: '/api/retention', service: 'audit' },
  { prefix: '/api/users', service: 'members' },
  { prefix: '/api/groups', service: 'members' },
  { prefix: '/api/resources', service: 'resources' },
  // Default for the per-type resolver registered below: unknown or not yet
  // resolvable -> admin-only. Without this entry the path would be unmapped,
  // and an unmapped path is "not a gated surface".
  { prefix: '/api/resource-usage', service: 'resources' },
  { prefix: '/api/license', service: 'license' },
  // Plan usage (hosted only; the routes answer 404 when plan limits are off).
  { prefix: '/api/usage', service: 'license' },
  { prefix: '/api/providers', service: 'providers' },
  { prefix: '/api/oauth-apps', service: 'oauth-apps' },
  { prefix: '/api/config', service: 'config' },
  { prefix: '/api/quota', service: 'projects' },
  { prefix: '/api/projects', service: 'projects' },
  { prefix: '/api/tokens', service: 'tokens' },
  { prefix: '/api/models', service: 'models' },
  { prefix: '/api/prompts', service: 'prompts' },
  // Enterprise prompt optimizer: optimizes prompts against datasets; it was
  // unmapped (no authorization at all).
  { prefix: '/api/prompt-optimizer', service: 'prompts' },
  { prefix: '/api/vector', service: 'vector' },
  { prefix: '/api/memory', service: 'memory' },
  { prefix: '/api/files', service: 'files' },
  { prefix: '/api/rag', service: 'rag' },
  { prefix: '/api/reranker', service: 'reranker' },
  { prefix: '/api/realtime', service: 'realtime' },
  { prefix: '/api/agents', service: 'agents' },
  // Agent skill library (`/api/skills`, `/api/skills/:id`): skills are agent
  // building blocks, so they ride the agents service. Previously unmapped,
  // which `enforceSessionRbac` treats as "not a gated surface".
  { prefix: '/api/skills', service: 'agents' },
  { prefix: '/api/tracing', service: 'tracing' },
  // NOTE (entity health): '/api/entity-health' is deliberately NOT mapped. The scoreboard covers
  // agents, models, knowledge bases, MCP servers and tools, so the plugin declares its read routes
  // `authz.authenticated()` and authorizes each entity type against its own service in the handler
  // (a blanket 'tracing' mapping would 403 viewers who may read models/rag/mcp/tools but not tracing).
  { prefix: '/api/inference-monitoring', service: 'inference-monitoring' },
  { prefix: '/api/guardrails', service: 'guardrails' },
  { prefix: '/api/evaluation', service: 'evaluations' },
  // Traffic snapshots sample production payloads into evaluation datasets —
  // gated as the evaluations service (dataset factory, not a viewer surface).
  { prefix: '/api/snapshots', service: 'evaluations' },
  // External log imports (OpenAI/Bedrock/Langfuse/gateway) — same dataset
  // factory tier as snapshots.
  { prefix: '/api/dataset-import', service: 'evaluations' },
  { prefix: '/api/redteam', service: 'redteam' },
  { prefix: '/api/analysis', service: 'analysis' },
  { prefix: '/api/pii', service: 'pii' },
  { prefix: '/api/mcp', service: 'mcp' },
  { prefix: '/api/tools', service: 'tools' },
  { prefix: '/api/connectors', service: 'connectors' },
  // Spec import helper (URL fetch) used by the MCP/Tool create dialogs.
  { prefix: '/api/specs', service: 'tools' },
  { prefix: '/api/browser', service: 'browser' },
  { prefix: '/api/flows', service: 'flows' },
  { prefix: '/api/crawler', service: 'crawler' },
  { prefix: '/api/websearch', service: 'websearch' },
  { prefix: '/api/ocr-jobs', service: 'ocr' },
  { prefix: '/api/automations', service: 'automations' },
  { prefix: '/api/alerts', service: 'alerts' },
  { prefix: '/api/cost', service: 'cost' },
  // Market reference prices (LiteLLM feed) backing the Cost pricing surfaces.
  { prefix: '/api/model-price-catalog', service: 'cost' },
  // Automated analysis reports (prescriptions engine) — a Cost surface.
  { prefix: '/api/prescriptions', service: 'cost' },
  // Cost intelligence (EE module; enterprise-402 gated in addition to RBAC).
  { prefix: '/api/abacus', service: 'abacus' },
  { prefix: '/api/device-center', service: 'gpu-fleet' },
  { prefix: '/api/device-models', service: 'device-models' },
  // Pre-rename address of the installer and bundle downloads (install commands already copied to machines).
  { prefix: '/api/gpu-fleet', service: 'gpu-fleet' },
  { prefix: '/api/sandbox', service: 'sandbox' },
  // Admin CRUD only. `/api/appgw/*` (the coding-agent data plane) is
  // deliberately NOT mapped: an RBAC mapping is what makes the onResponse hook
  // enqueue an audit row, and one row per inner-loop turn would flood
  // audit_logs. The gateway writes its own request records instead.
  { prefix: '/api/ai-app-gateway', service: 'ai-app-gateway' },
  { prefix: '/api/governance', service: 'governance' },
  { prefix: '/api/cluster', service: 'cluster' },
  { prefix: '/api/portals', service: 'portals' },
  // Admin API only. '/api/public/channels' (Bot Framework webhook, JWT-verified in the handler) is deliberately not mapped.
  { prefix: '/api/channels', service: 'channels' },
  { prefix: '/api/iam', service: 'iam' },
  { prefix: '/api/webhooks', service: 'webhooks' },
];

export function isPermissionService(value: unknown): value is PermissionService {
  return typeof value === 'string' && SERVICE_IDS.has(value as PermissionService);
}

export function isServicePermissionLevel(value: unknown): value is ServicePermissionLevel {
  return typeof value === 'string' && SERVICE_PERMISSION_LEVELS.includes(value as ServicePermissionLevel);
}

export function normalizeServicePermissions(value: unknown): UserServicePermissions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const normalized: UserServicePermissions = {};
  for (const [service, level] of Object.entries(value as Record<string, unknown>)) {
    if (isPermissionService(service) && isServicePermissionLevel(level)) {
      normalized[service] = level;
    }
  }
  return normalized;
}

export function getServiceDefinition(service: PermissionService): RbacServiceDefinition {
  return RBAC_SERVICE_DEFINITIONS.find((definition) => definition.id === service)
    ?? RBAC_SERVICE_DEFINITIONS[0];
}

/**
 * A prefix whose owning service depends on a path segment (e.g.
 * `/api/resource-usage/:type/:id` is gated by the service that owns `:type`).
 * The resolver lives with the module that knows the mapping, so rbac.ts never
 * imports it (no cycles). Returning null falls through to ROUTE_PREFIXES.
 */
export type PathServiceResolver = (pathname: string) => PermissionService | null;

const pathServiceResolvers = new Map<string, PathServiceResolver>();

function normalizeResolverPrefix(prefix: string): string {
  return prefix.length > 1 && prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
}

/** Registers (or replaces) the resolver for a path prefix. Idempotent per prefix. */
export function registerPathServiceResolver(prefix: string, resolver: PathServiceResolver): void {
  pathServiceResolvers.set(normalizeResolverPrefix(prefix), resolver);
}

/** Test seam. */
export function resetPathServiceResolversForTests(): void {
  pathServiceResolvers.clear();
}

/**
 * Paths that sit under a mapped prefix but are NOT gated by its service. First match wins; `null` = no service (the route
 * declares `authz.authenticated()` itself, so any signed-in caller of the tenant reaches it - for what a person does to
 * their own account).
 *
 *   /api/users/me/...              what a person does about themself (asking for access, connecting their own MCP
 *                                  accounts); nothing else may live here without declaring how it is authorized
 *   /api/users/:id/projects        adding a person to projects: the `projects` service, like /api/projects/:id/members;
 *                                  the handler lets only owners, admins and the project admin of EVERY project named through
 *   /api/governance/sessions/:id/content
 *                                  the conversation a Governance source kept (prompts, answers, tool input and output):
 *                                  its own service, `governance-content`, so the Governance read level alone never shows
 *                                  it; the handler writes every read to the audit log
 */
const PATH_SERVICE_OVERRIDES: Array<{ pattern: RegExp; service: PermissionService | null }> = [
  { pattern: /^\/api\/users\/me(\/|$)/, service: null },
  { pattern: /^\/api\/users\/[^/]+\/projects$/, service: 'projects' },
  { pattern: /^\/api\/governance\/sessions\/[^/]+\/content$/, service: 'governance-content' },
];

export function getPermissionServiceForPath(pathname: string): PermissionService | null {
  const normalized = pathname.endsWith('/') && pathname !== '/'
    ? pathname.slice(0, -1)
    : pathname;
  // Agent machine-to-machine traffic (heartbeats, commands, sockets) authenticates itself and is not an RBAC surface.
  if (normalized.startsWith('/api/device-center/agent/')) return null;
  const override = PATH_SERVICE_OVERRIDES.find(({ pattern }) => pattern.test(normalized));
  if (override) return override.service;
  for (const [prefix, resolver] of pathServiceResolvers) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      let resolved: PermissionService | null = null;
      try {
        resolved = resolver(normalized);
      } catch {
        // A throwing resolver must never open the gate: fall back to the static map.
        resolved = null;
      }
      if (resolved) return resolved;
    }
  }
  const match = ROUTE_PREFIXES.find(({ prefix }) =>
    normalized === prefix || normalized.startsWith(`${prefix}/`),
  );
  return match?.service ?? null;
}

export function getRequiredPermissionLevel(
  method: string,
  service: PermissionService,
): ServicePermissionLevel {
  const definition = getServiceDefinition(service);
  const normalizedMethod = method.toUpperCase();

  if (normalizedMethod === 'GET' || normalizedMethod === 'HEAD' || normalizedMethod === 'OPTIONS') {
    return 'read';
  }

  return definition.adminService ? 'admin' : 'write';
}

export function getRoleDefaultPermission(
  role: string | undefined,
  service: PermissionService,
): ServicePermissionLevel {
  if (role === 'owner' || role === 'admin') {
    return 'admin';
  }

  const definition = getServiceDefinition(service);
  if (definition.adminService) {
    return 'none';
  }

  // project_admin kept for backward compat with legacy user records
  if (role !== 'project_admin' && role !== 'user') return 'none';
  return definition.defaultMemberLevel ?? 'write';
}

/**
 * Returns the effective service permission for a user within a specific project.
 *
 * Resolution order:
 *   1. Explicit servicePermissions on the UserProject record
 *   2. Role default: project_admin → write on non-admin services, member → write
 *
 * For future Group support, call this once for the direct UserProject membership and once
 * for each GroupProject the user inherits, then take the highest level across all results.
 */
export function getEffectiveProjectPermission(
  userProject: RbacProjectLike,
  service: PermissionService,
): ServicePermissionLevel {
  const explicit = normalizeServicePermissions(userProject.servicePermissions)[service];
  if (explicit) return explicit;

  const definition = getServiceDefinition(service);
  if (definition.adminService) {
    return userProject.role === 'project_admin' ? 'read' : 'none';
  }

  return definition.defaultMemberLevel ?? 'write';
}

/**
 * Resolves the final effective permission for a user in a project context.
 *
 * - Owners/admins bypass project-level checks entirely.
 * - Regular users inherit permissions from their UserProject record.
 * - When groups are introduced, pass groupProjects and the highest permission wins.
 */
export function resolveEffectivePermission(params: {
  tenantRole: string | undefined;
  tenantServicePermissions?: UserServicePermissions | null;
  userProject?: RbacProjectLike | null;
  /** Future: pass GroupProject memberships for group-inherited permissions. */
  groupProjects?: RbacProjectLike[];
  service: PermissionService;
}): ServicePermissionLevel {
  const { tenantRole, tenantServicePermissions, userProject, groupProjects = [], service } = params;

  if (tenantRole === 'owner' || tenantRole === 'admin') {
    return 'admin';
  }

  // Tenant-level explicit override (admin-granted exception)
  const tenantExplicit = normalizeServicePermissions(tenantServicePermissions)[service];
  if (tenantExplicit) return tenantExplicit;

  if (!userProject) {
    return 'none';
  }

  // Direct project membership
  const direct = getEffectiveProjectPermission(userProject, service);

  // Union with group-inherited permissions (future groups)
  const groupMax = groupProjects.reduce<ServicePermissionLevel>((best, gp) => {
    const gLevel = getEffectiveProjectPermission(gp, service);
    return LEVEL_RANK[gLevel] > LEVEL_RANK[best] ? gLevel : best;
  }, 'none');

  return LEVEL_RANK[direct] >= LEVEL_RANK[groupMax] ? direct : groupMax;
}

export function getEffectiveServicePermission(
  user: RbacUserLike,
  service: PermissionService,
): ServicePermissionLevel {
  if (user.role === 'owner') {
    return 'admin';
  }

  const explicit = normalizeServicePermissions(user.servicePermissions)[service];
  return explicit ?? getRoleDefaultPermission(user.role, service);
}

/**
 * A group's tenant-level grant as seen by the permission resolver: a tenant
 * role and/or explicit service-permission overrides applied to every member.
 */
export interface GroupTenantGrant {
  tenantRole?: UserRole;
  servicePermissions?: UserServicePermissions | null;
}

/**
 * Effective tenant-level service permission for a user, unioned with the
 * tenant-level grants of every group they belong to. Highest level wins, so a
 * group can only ever raise a user's access, never lower it.
 */
export function getEffectiveServicePermissionWithGroups(
  user: RbacUserLike,
  groupGrants: GroupTenantGrant[],
  service: PermissionService,
): ServicePermissionLevel {
  let best = getEffectiveServicePermission(user, service);
  if (LEVEL_RANK[best] === LEVEL_RANK.admin) return best;

  for (const grant of groupGrants) {
    const level = getEffectiveServicePermission(
      { role: grant.tenantRole, servicePermissions: grant.servicePermissions },
      service,
    );
    if (LEVEL_RANK[level] > LEVEL_RANK[best]) best = level;
  }
  return best;
}

/** Merge several service-permission maps, keeping the highest level per service. */
export function mergeServicePermissions(
  maps: Array<UserServicePermissions | null | undefined>,
): UserServicePermissions {
  const merged: UserServicePermissions = {};
  for (const map of maps) {
    const normalized = normalizeServicePermissions(map);
    for (const [service, level] of Object.entries(normalized) as Array<[PermissionService, ServicePermissionLevel]>) {
      const current = merged[service];
      if (!current || LEVEL_RANK[level] > LEVEL_RANK[current]) {
        merged[service] = level;
      }
    }
  }
  return merged;
}

export function hasServicePermission(
  user: RbacUserLike,
  service: PermissionService,
  required: ServicePermissionLevel,
): boolean {
  return LEVEL_RANK[getEffectiveServicePermission(user, service)] >= LEVEL_RANK[required];
}

/**
 * Effective service permission for a caller, folding in group grants and an
 * optional API-token scope — the same inputs `authorizeServiceRequest` uses to
 * gate a whole route, exposed for call sites that must additionally gate one
 * specific, more dangerous sub-action of an otherwise write-level service at a
 * stricter level (e.g. requiring 'admin' for a capability the route itself
 * only requires 'write' for). A token scope can only narrow the result, never
 * widen it, mirroring `authorizeServiceRequest`'s least-privilege contract.
 */
export function resolveCurrentServicePermission(
  user: RbacUserLike,
  service: PermissionService,
  groupGrants: GroupTenantGrant[] = [],
  tokenScope?: UserServicePermissions | null,
): ServicePermissionLevel {
  let current = getEffectiveServicePermissionWithGroups(user, groupGrants, service);
  if (tokenScope != null) {
    const scopedLevel = normalizeServicePermissions(tokenScope)[service] ?? 'none';
    current = minPermission(current, scopedLevel);
  }
  return current;
}

export type ServiceAuthorizationResult =
  | { allowed: true; service: PermissionService; required: ServicePermissionLevel }
  | {
      allowed: false;
      service: PermissionService;
      required: ServicePermissionLevel;
      current: ServicePermissionLevel;
    };

/**
 * The service-level decision for an ALREADY RESOLVED service (the route's owner
 * is known: from the path map or from an explicit route declaration). `level`
 * overrides the method-derived required level (route declaration
 * `{ kind: 'service', level }`).
 */
export function authorizeService(
  user: RbacUserLike,
  method: string,
  service: PermissionService,
  groupGrants: GroupTenantGrant[] = [],
  tokenScope?: UserServicePermissions | null,
  level?: ServicePermissionLevel,
): ServiceAuthorizationResult {
  const required = level ?? getRequiredPermissionLevel(method, service);
  let current = getEffectiveServicePermissionWithGroups(user, groupGrants, service);
  // Least-privilege API-token scope: when the token carries its own
  // servicePermissions allowlist, cap the effective level at that scope (a
  // service absent from the map → `none`). `tokenScope == null` means the token
  // is unscoped and inherits the owner's permissions unchanged (legacy tokens).
  if (tokenScope != null) {
    const scopedLevel = normalizeServicePermissions(tokenScope)[service] ?? 'none';
    current = minPermission(current, scopedLevel);
  }
  if (LEVEL_RANK[current] >= LEVEL_RANK[required]) {
    return { allowed: true, service, required };
  }

  return {
    allowed: false,
    current,
    required,
    service,
  };
}

export function authorizeServiceRequest(
  user: RbacUserLike,
  method: string,
  pathname: string,
  groupGrants: GroupTenantGrant[] = [],
  tokenScope?: UserServicePermissions | null,
): { allowed: true; service: PermissionService | null; required?: ServicePermissionLevel } | {
  allowed: false;
  service: PermissionService;
  required: ServicePermissionLevel;
  current: ServicePermissionLevel;
} {
  const service = getPermissionServiceForPath(pathname);
  if (!service) {
    return { allowed: true, service: null };
  }
  return authorizeService(user, method, service, groupGrants, tokenScope);
}
