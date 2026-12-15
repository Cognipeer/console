import type { ObjectId } from 'mongodb';
import type { IModelPricing, IUsageAttributionFields } from './types.base';
import type { GuardrailAction, GuardrailHookId, GuardrailType, IMcpServerOwner, IResourceAccessList } from './types.domain';
// ── Memory types ─────────────────────────────────────────────────────────

export type MemoryScope = 'user' | 'agent' | 'session' | 'global';
export type MemorySource = 'chat' | 'api' | 'agent' | 'manual';
export type MemoryStoreStatus = 'active' | 'inactive' | 'error';
export type MemoryItemStatus = 'active' | 'archived' | 'expired';

export interface IMemoryStoreConfig {
  embeddingDimension: number;
  metric: 'cosine' | 'euclidean' | 'dotproduct';
  defaultScope: MemoryScope;
  deduplication: boolean;
  /** Stored for compatibility; nothing summarizes memories yet. */
  autoSummarize: boolean;
  /** New memories are refused (`MemoryStoreFullError`) once the store holds this many. */
  maxMemories?: number;
  /** A memory expires this many days after it is written or its content changes; expired ones are not recalled. */
  ttlDays?: number;
}

export interface IMemoryStore {
  _id?: ObjectId | string;
  tenantId: string;
  projectId: string;
  key: string;
  name: string;
  description?: string;
  vectorProviderKey: string;
  vectorIndexKey: string;
  embeddingModelKey: string;
  config: IMemoryStoreConfig;
  status: MemoryStoreStatus;
  memoryCount: number;
  lastActivityAt?: Date;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IMemoryItem {
  _id?: ObjectId | string;
  tenantId: string;
  projectId: string;
  storeKey: string;
  content: string;
  contentHash: string;
  summary?: string;
  scope: MemoryScope;
  scopeId?: string;
  metadata: Record<string, unknown>;
  tags: string[];
  source?: MemorySource;
  importance: number;
  accessCount: number;
  lastAccessedAt?: Date;
  embeddingVersion: string;
  vectorId: string;
  expiresAt?: Date;
  status: MemoryItemStatus;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IGuardrailEvaluationLog extends IUsageAttributionFields {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  guardrailId: string;
  guardrailKey: string;
  guardrailName: string;
  guardrailType: GuardrailType;
  /**
   * Phase the evaluation ran in — decided by the binding slot, not the
   * guardrail. Rows written before the hook plane carry only the two legacy
   * phases; rows written by a hook carry the hook id, which is strictly more
   * informative (a blocked tool call and a redacted response are both
   * 'output' under the old vocabulary).
   */
  target: 'input' | 'output' | GuardrailHookId;
  action: GuardrailAction;
  passed: boolean;
  findings: Array<{
    type: string;
    category: string;
    severity: 'low' | 'medium' | 'high';
    message: string;
    action: string;
    block: boolean;
    value?: string;
    /** 0–1 detector confidence; PII findings carry it, other families may not. */
    confidence?: number;
  }>;
  inputText?: string;
  latencyMs?: number;
  source?: string;
  requestId?: string;
  message?: string | null;
  /**
   * The hook that produced this row, when one did — a GuardrailHookId. Typed
   * as a plain string because the column is TEXT and rows survive a contract
   * change: a value this build does not know must still read back rather than
   * fail the row mapper. Absent on every pre-hook-plane row.
   */
  hook?: string;
  /**
   * The EFFECTIVE decision, i.e. already neutralised to 'allow' when the
   * guardrail ran in monitor mode. This is what actually happened, not what
   * the checks wanted — one of 'allow' | 'flag' | 'warn' | 'redact' | 'block'.
   * `action` above stays the legacy projection so existing aggregations keep
   * bucketing the same way.
   */
  decision?: string;
  /** 0–100. Has no legacy column to live in, hence its own field. */
  riskScore?: number;
  /** The agent whose run was evaluated (its text or a tool call); absent for every other caller and older rows. */
  agentKey?: string;
  createdAt?: Date;
}

export interface IGuardrailEvalAggregate {
  guardrailId: string;
  totalEvaluations: number;
  passedCount: number;
  failedCount: number;
  passRate: number;
  avgLatencyMs: number | null;
  findingsByType: Record<string, number>;
  findingsBySeverity: Record<string, number>;
  timeseries?: Array<{
    period: string;
    total: number;
    passed: number;
    failed: number;
  }>;
}

// ── Config (Secret/Configuration Management) types ───────────────────────

export type ConfigValueType = 'string' | 'number' | 'boolean' | 'json';

/**
 * A reference to one config item, stored where a value would otherwise be typed (agent sandbox env and
 * secrets, sandbox template and instance env). Resolved by id when the value is used, so a value changed
 * in Config reaches the next run or launch. See `lib/services/config/configRefs.ts`.
 */
export interface IConfigValueRef {
  /** Config item id: what the reference resolves by (an item key is unique only within its group). */
  configId: string;
  /** The item's key when the reference was saved: shown in the UI and used to find the item again on import. */
  key: string;
  /** The item's group (items never move between groups), so "used by" on the group finds this reference too. */
  groupId?: string;
}

/**
 * A whole config group bound at once: every item in it, including items added later, becomes a variable
 * named after the item key (`cfg-openai-api-key` -> `OPENAI_API_KEY`). A variable set by name wins.
 */
export interface IConfigGroupRef {
  /** Config group id: what the reference resolves by. */
  groupId: string;
  /** The group's key when the reference was saved. */
  key: string;
}

export interface IConfigGroup {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  key: string;
  name: string;
  description?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IConfigItem {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  groupId: string;
  key: string;
  name: string;
  description?: string;
  /** Stored value. If `isSecret` is true, this is encrypted at rest. */
  value: string;
  valueType: ConfigValueType;
  isSecret: boolean;
  tags?: string[];
  version: number;
  metadata?: Record<string, unknown>;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IConfigAuditLog {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  configKey: string;
  action: 'create' | 'update' | 'delete' | 'read';
  previousValue?: string;
  newValue?: string;
  version?: number;
  performedBy: string;
  ipAddress?: string;
  userAgent?: string;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
}

// ── MCP Server types ─────────────────────────────────────────────────────

export type McpServerStatus = 'active' | 'disabled';

/**
 * `console_identity`: no stored secret; each call carries a token Console signs for the person behind it (lib/iam/consoleIdentity.ts).
 * `oauth2`: the upstream is an OAuth 2.0 protected resource; the access token comes from a connection of the server's
 * workspace OAuth app (`IOAuthConnection`, lib/services/oauth/) and is renewed before it ends.
 * `workload_grant`: no stored secret; Console signs a workload authorization grant for the agent making the call and
 * exchanges it at the upstream's authorization server for an access token (lib/oauth/workloadGrantClient.ts).
 */
export type McpAuthType = 'none' | 'token' | 'header' | 'basic' | 'console_identity' | 'oauth2' | 'workload_grant';

/**
 * The settings of a `workload_grant` upstream (an MCP server or a connected agent); every field is optional.
 * Validated by `parseWorkloadGrantConnectionConfig` (lib/oauth/workloadGrantClient.ts).
 */
export interface IWorkloadGrantConnectionConfig {
  /** The authorization server's issuer identifier; absent: discovered from the upstream (RFC 9728). */
  authorizationServer?: string;
  /** RFC 8707 resource sent with the token request; absent: the protected resource metadata's, else the upstream URL. */
  resource?: string;
  /** Space-separated scope asked for. */
  scope?: string;
  /** `aud_tenant` claim put in the grant, for an authorization server that serves several tenants. */
  audTenant?: string;
}

/** The grant an `oauth2` upstream is connected with. */
export type McpOAuthGrant = 'authorization_code' | 'client_credentials';

/**
 * Whose connection a call uses: `tenant` one shared connection an administrator connects; `user` each person's
 * own (connected by them, never shared); `user_then_tenant` the person's own, else the shared one.
 */
export type McpOAuthConnectionMode = 'tenant' | 'user' | 'user_then_tenant';

/**
 * How an `oauth2` upstream signs in: with a workspace OAuth app (Settings → OAuth apps, `IOAuthApp`), which holds the
 * client and its secret. The server holds no client of its own; the tokens are the app's connections
 * (`IOAuthConnection`), one per owner and resource.
 */
export interface IMcpOAuthConfig {
  /**
   * The OAuth app. An app Console registered for this server (dynamic registration) is one of its own, listed as
   * automatic. Absent: none chosen yet, and the server cannot be called.
   */
  appId?: string;
  grant: McpOAuthGrant;
  /** What the server's calls ask for; within the app's allowed scopes. */
  scopes?: string[];
  /** RFC 8707 resource indicator sent with the authorization and token requests (default: the MCP server URL). */
  resource?: string;
  /** Absent: the deployment's default (`MCP_OAUTH_DEFAULT_CONNECTION_MODE`, `tenant` unless set). */
  connectionMode?: McpOAuthConnectionMode;
}

export interface IMcpAuthConfig {
  type: McpAuthType;
  /** For 'token': the bearer token value */
  token?: string;
  /** For 'header': custom header name + value */
  headerName?: string;
  headerValue?: string;
  /** For 'basic': username + password */
  username?: string;
  password?: string;
  /** For 'oauth2': the client and the authorization server (never the tokens). */
  oauth?: IMcpOAuthConfig;
  /** For 'workload_grant': where the grant is exchanged (nothing secret). */
  workloadGrant?: IWorkloadGrantConnectionConfig;
  /**
   * Encrypted-at-rest secret payload (AES-256-GCM). When set, the plaintext
   * secret fields above are absent from the stored record and must be
   * recovered through the MCP secret vault before use.
   */
  sealed?: string;
}

/**
 * Where the server's tools come from. Legacy records (no field) are 'openapi'.
 * 'internal' backs a console-native capability (e.g. a Knowledge Base module)
 * instead of an external upstream — see `src/lib/services/mcp/internal/`.
 * 'composite' republishes a curated set of tools from other MCP servers on
 * this tenant under one endpoint — see `src/lib/services/mcp/composite.ts`.
 */
export type McpSourceType = 'openapi' | 'remote' | 'stdio' | 'internal' | 'composite';

/** Protocols the gateway exposes for a server. */
export type McpExposureProtocol = 'streamable-http' | 'sse';

/** How callers authenticate against the exposed MCP endpoint. */
export type McpAccessMode = 'token' | 'public';

/**
 * Optional header authentication of an exposed MCP endpoint: clients that can send one custom request header
 * (not `Authorization: Bearer`) may carry their credential in it. Holds a header NAME only, never a secret.
 */
export interface IMcpHeaderAuthConfig {
  /** Off unless exactly `true`. */
  enabled: boolean;
  /** The request header that carries the credential, as typed by the admin (compared case-insensitively). */
  headerName: string;
}

export interface IMcpExposureConfig {
  protocols: McpExposureProtocol[];
  accessMode: McpAccessMode;
  /**
   * Optional. Absent, `null` (what a MongoDB write of `undefined` leaves) or malformed reads as off. Never write
   * `undefined` or `null` inside `exposure`: omit the key.
   */
  headerAuth?: IMcpHeaderAuthConfig;
}

/** Upstream remote MCP server the gateway proxies. */
export interface IMcpRemoteConfig {
  url: string;
  transport: 'streamable-http' | 'sse';
}

export type McpStdioRuntime = 'npx' | 'uvx';
export type McpStdioExecutionMode = 'subprocess' | 'sandbox';

export interface IMcpSandboxResources {
  cpuCores?: number;
  memoryMb?: number;
}

/** Locally-launched MCP server (npx / uvx package) config. */
export interface IMcpStdioConfig {
  runtime: McpStdioRuntime;
  /** Package spec, e.g. "@modelcontextprotocol/server-everything" or "mcp-server-fetch" */
  packageName: string;
  args?: string[];
  /** Plaintext env var names → values. Secret values are sealed into envSealed. */
  env?: Record<string, string>;
  /** Encrypted-at-rest env payload (AES-256-GCM JSON of Record<string,string>). */
  envSealed?: string;
  executionMode: McpStdioExecutionMode;
  /** Only for executionMode 'sandbox'. */
  sandbox?: {
    templateKey?: string;
    resources?: IMcpSandboxResources;
    /** Persistent sandbox instance backing this server (set once provisioned). */
    instanceId?: string;
  };
}

/**
 * Guardrail binding for an MCP server's tool calls.
 *
 * The server selects a guardrail and the guardrail's own mode (enforce /
 * monitor / disabled) governs; such a binding is written as `mode: 'enforce'`
 * with the key, and 'off' means no guardrail. `mode` keeps the MCP vocabulary
 * ('off' rather than 'disabled'); the read-time normaliser folds 'off' onto
 * GuardrailMode.
 *
 * Bindings saved before a guardrail could be selected may still hold:
 *   · 'monitor': the server's calls are evaluated, never blocked;
 *   · a mode without `guardrailKey`: the tenant's default tool guardrail,
 *     which is what keeps the sandbox toolbox armed without per-server setup.
 */
export interface IMcpGuardrailConfig {
  guardrailKey?: string;
  mode: 'off' | 'monitor' | 'enforce';
}

export interface IMcpServer {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  key: string;
  name: string;
  description?: string;
  /** Tool source. Legacy records without the field are treated as 'openapi'. */
  sourceType?: McpSourceType;
  /** Raw OpenAPI spec JSON string (sourceType 'openapi' only). */
  openApiSpec?: string;
  /** Remote upstream MCP config (sourceType 'remote'). */
  remoteConfig?: IMcpRemoteConfig;
  /** Stdio launch config (sourceType 'stdio'). */
  stdioConfig?: IMcpStdioConfig;
  /** Parsed/discovered tool definitions */
  tools: IMcpTool[];
  /** When tools were last discovered from a remote/stdio source. */
  toolsDiscoveredAt?: Date;
  /** Upstream base URL (sourceType 'openapi'). */
  upstreamBaseUrl?: string;
  /** Authentication for upstream API/MCP calls */
  upstreamAuth: IMcpAuthConfig;
  /** Endpoint exposure: enabled protocols + access mode. Default: both + token. */
  exposure?: IMcpExposureConfig;
  /** Guardrail binding for tool.pre / tool.post enforcement. */
  guardrail?: IMcpGuardrailConfig;
  /** Who may use this server's tools in an agent run. Absent = everyone who can run the agent (`IResourceAccessList`). */
  access?: IResourceAccessList;
  /**
   * Present for a server created inside an agent (only that agent lists, uses and manages it, `IAgentResourceOwner`)
   * or added by a person in a portal (only that person's own agents use it, `IPersonResourceOwner`).
   */
  owner?: IMcpServerOwner;
  status: McpServerStatus;
  /** Unique slug used in the public MCP endpoint URL */
  endpointSlug: string;
  totalRequests?: number;
  /** Last runtime error observed for this server (stdio spawn/remote probe). */
  lastError?: { message: string; at: Date } | null;
  metadata?: Record<string, unknown>;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * The server's `updatedAt` as it was read: a fenced `updateMcpServer` writes only if it is still that (nothing wrote
 * the server since), atomically. Every write of a server moves `updatedAt`.
 */
export interface McpServerWriteFence {
  updatedAt: Date | string | undefined;
}

/** MCP spec `ToolAnnotations` — behaviour hints clients use to gate approval. */
export interface IMcpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Where a composite server's tool actually came from (sourceType 'composite' only). */
export interface IMcpToolOrigin {
  /** The member MCP server's _id — the durable reference; keys can be renamed. */
  serverId: string;
  /** Denormalised for display; refreshed on every composite reconcile. */
  serverKey: string;
  /** The tool's real name on the member server (after the member's own rename, if any). */
  realName: string;
}

export interface IMcpTool {
  name: string;
  /** Human-readable display name (MCP `Tool.title`): an upstream's own, or an OpenAPI operation's summary. */
  title?: string;
  description: string;
  /** JSON Schema for tool input parameters */
  inputSchema: Record<string, unknown>;
  /** Behaviour hints advertised in `tools/list`. */
  annotations?: IMcpToolAnnotations;
  /** HTTP method mapped from the OpenAPI operation (sourceType 'openapi'). */
  httpMethod?: string;
  /** Path template from the OpenAPI spec (sourceType 'openapi'). */
  httpPath?: string;
  /** Set only on a composite server's snapshot tools — which member it routes to. */
  origin?: IMcpToolOrigin;
}

/**
 * Who initiated an MCP tool call. `connector`: a client that authenticated with the server's own header secret (no
 * person and no API token behind the call).
 */
export type McpCallerType = 'dashboard' | 'api' | 'agent' | 'public' | 'connector';

/** Which surface the call arrived on. */
export type McpCallTransport = 'rest' | 'jsonrpc' | 'sse' | 'internal';

export interface IMcpRequestLog extends IUsageAttributionFields {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  /**
   * Durable reference to the server that wrote this row. Always stamped on
   * new rows (see `logMcpRequest`); absent only on rows written before this
   * field existed. `serverKey` is a slug of the server's *name* and gets
   * recycled if the server is deleted and a new one is created with the
   * same name — `serverId` is what actually scopes a server's Logs tab.
   */
  serverId?: string;
  serverKey: string;
  toolName: string;
  status: 'success' | 'error';
  requestPayload?: Record<string, unknown>;
  responsePayload?: Record<string, unknown>;
  errorMessage?: string;
  latencyMs?: number;
  callerTokenId?: string;
  callerType?: McpCallerType;
  callerUserId?: string;
  transport?: McpCallTransport;
  sourceType?: McpSourceType;
  /** SSE session id when the call arrived over an SSE session. */
  sessionId?: string;
  /**
   * Set only on the member-server-scoped log a composite writes alongside
   * its own external-facing log entry: the composite's key. Lets a member's
   * own Logs tab show which calls arrived directly vs. via a composite.
   */
  viaServerKey?: string;
  createdAt?: Date;
}

// ── MCP audit log ─────────────────────────────────────────────────────────

export type McpAuditAction =
  | 'create'
  | 'update'
  | 'delete'
  | 'status_change'
  | 'exposure_change'
  | 'secrets_change'
  | 'tools_refresh'
  | 'tools_review'
  | 'playground_execute'
  | 'oauth_connect'
  | 'oauth_disconnect'
  | 'oauth_refresh_failed'
  | 'oauth_revoke'
  | 'header_secret_set'
  | 'header_secret_rotate'
  | 'header_secret_revoke'
  | 'header_secret_denied';

export interface IMcpAuditLog {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  serverId?: string;
  serverKey: string;
  action: McpAuditAction;
  /** Field-level diff with secrets masked. */
  changes?: Record<string, { from?: unknown; to?: unknown }>;
  performedBy: string;
  ipAddress?: string;
  userAgent?: string;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
}

/**
 * Scopes an MCP request-log query to one server by its durable `serverId`.
 * `serverKey` only labels the aggregate result; it is never matched, so a
 * deleted-and-recreated server's recycled key can't pull in the
 * predecessor's history. See `mcpLogScope` in mcp/requestLog.ts.
 */
export interface McpLogServerScope {
  serverId: string;
  serverKey: string;
}

/** Filters of a server's request-log list and count. Every field is optional and ANDed. */
export interface McpRequestLogFilter {
  from?: Date;
  to?: Date;
  status?: string;
  keyword?: string;
  toolName?: string;
  /** See `database/provider/mcpLogOutcome.ts`. */
  outcome?: 'success' | 'error' | 'blocked' | 'rate_limited' | 'auth_required' | 'not_allowed';
  callerType?: McpCallerType;
  callerUserId?: string;
  callerTokenId?: string;
}

/** One tool's calls over a window (the monitor's per-tool table). */
export interface IMcpToolRequestSummary {
  toolName: string;
  calls: number;
  /** Calls that failed for another reason than a refusal. */
  errors: number;
  blocked: number;
  rateLimited: number;
  avgLatencyMs: number | null;
}

export interface IMcpRequestAggregate {
  serverKey: string;
  totalRequests: number;
  successCount: number;
  errorCount: number;
  avgLatencyMs: number | null;
  toolBreakdown: Record<string, number>;
  timeseries?: Array<{
    period: string;
    total: number;
    success: number;
    errors: number;
  }>;
}

// ── MCP Hub (enterprise module) ──────────────────────────────────────────
// A hub is a curated catalog of MCP servers shared externally as a
// discovery API (list/search/detail). Execution stays on the per-server
// endpoints — the hub only publishes metadata + connection info.

export type McpHubStatus = 'active' | 'disabled';

export interface IMcpHubExposureConfig {
  accessMode: McpAccessMode;
}

export interface IMcpHub {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  key: string;
  name: string;
  description?: string;
  /** Member MCP servers by `key` (project-scoped, curated order preserved). */
  serverKeys: string[];
  /** Default: token. Public hubs are addressed by {tenantId, endpointSlug}. */
  exposure?: IMcpHubExposureConfig;
  status: McpHubStatus;
  /** Unique slug used in the public hub URL. */
  endpointSlug: string;
  metadata?: Record<string, unknown>;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

// ── Cluster: nodes & instance assignments ────────────────────────────────

export type NodeRole = 'main' | 'worker' | 'all';
export type NodeStatus = 'online' | 'offline' | 'draining';

export interface INodeRecord {
  name: string;
  role: NodeRole;
  url: string | null;
  tags: string[];
  status: NodeStatus;
  lastHeartbeatAt: Date;
  startedAt: Date;
  version: string | null;
  hostname: string | null;
  pid: number | null;
}

export type InstanceEntityType =
  | 'agent'
  | 'mcp'
  | 'browser'
  | 'inference-server'
  | 'alert-rule'
  | 'automation'
  | 'crawler'
  | 'ocr'
  | 'batch';

export type InstanceAssignmentMode = 'strict' | 'preferred';

export interface IInstanceAssignment {
  entityType: InstanceEntityType;
  entityId: string;
  nodeName: string;
  mode: InstanceAssignmentMode;
  updatedAt: Date;
  updatedBy: string | null;
}

// ── Beta access codes (main database) ────────────────────────────────────

export type BetaAccessCodeStatus = 'active' | 'used' | 'disabled';

export interface IBetaAccessCode {
  /** The code itself (stored normalized: trimmed, uppercase). Unique. */
  code: string;
  status: BetaAccessCodeStatus;
  note: string | null;
  usedByEmail: string | null;
  usedAt: Date | null;
  createdAt: Date;
}

// ── External model pricing (tenant-scoped) ───────────────────────────────
// Reference prices for models observed via agent observability (traces) that
// do NOT exist in the Model Hub — agents often call providers directly, so
// the hub has no record to price their usage with. Entries here are pricing
// references only: they are never servable and never appear in the hub.

/** One effective-dated price. Ingest/reprice pick the version whose
 *  `effectiveFrom` is the latest one <= the usage day. */
export interface IExternalPricingVersion {
  /** UTC day 'YYYY-MM-DD' the price takes effect; '' = since the beginning. */
  effectiveFrom: string;
  pricing: IModelPricing;
  updatedBy?: string;
  updatedAt?: Date;
}

export interface IExternalModelPricing {
  _id?: ObjectId | string;
  tenantId: string;
  /** '' = tenant-wide; a project-scoped entry overrides it for that project. */
  projectId?: string;
  /** Model name as reported in trace events, kept verbatim for display. */
  modelName: string;
  /** Lowercased modelName — the unique/match key (trace names vary in case). */
  normalizedName: string;
  /** Price effective as of the latest update — kept for display/back-compat.
   *  Per-day resolution uses `versions` when present. */
  pricing: IModelPricing;
  /** Effective-dated price history, ascending by `effectiveFrom`. Entries
   *  created before versioning shipped have only `pricing`. */
  versions?: IExternalPricingVersion[];
  createdBy?: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

// ── Device Center (tenant-scoped) ────────────────────────────────────────────

export type GpuHostStatus =
  /** Created via console, awaiting first agent handshake. (legacy single-host flow) */
  | 'pending'
  /** Self-registered via fleet token, awaiting admin claim. */
  | 'pending_claim'
  | 'online'
  | 'offline'
  | 'draining'
  | 'archived';
export type GpuHostProvider = 'azure' | 'aws' | 'gcp' | 'self';
export type GpuHostAccelerator =
  | 'nvidia-gpu'
  | 'apple-silicon'
  | 'amd-gpu'
  | 'cpu';
export type GpuHostGpuFramework = 'cuda' | 'rocm' | 'metal' | 'none';

export interface IGpuHost {
  _id?: string;
  tenantId: string;
  /** UUID, stable across rename. Used in agent JWT as `sub`. */
  id: string;
  /** Admin-facing name. Defaults to OS hostname; renamable. */
  name: string;
  provider: GpuHostProvider;
  status: GpuHostStatus;
  /** Hash of the active agent token; raw token never stored. */
  agentTokenHash: string | null;
  /** Token version — bumped on rotation. */
  agentTokenVersion: number;
  /** Hash of the pending one-time registration token (cleared after handshake). */
  registrationTokenHash: string | null;
  registrationTokenExpiresAt: Date | null;
  /** Last reported inventory (snapshot JSON). */
  inventory: Record<string, unknown> | null;
  /** Accelerator family — derived from inventory, surfaced for fast filtering. */
  accelerator: GpuHostAccelerator;
  /** GPU framework available on this host. */
  gpuFramework: GpuHostGpuFramework;
  /** IP/hostname the console + pool proxy use to reach this host's containers. */
  serviceAddress: string | null;
  /**
   * How the console reaches the models on this host (direct ports, the agent
   * gateway, or the agent's outbound relay) plus the gateway credentials the
   * agent reported. Null = direct, nothing reported yet (older agents report nothing).
   */
  connection?: IGpuHostConnection | null;
  /** When true, admins may open remote shell sessions. Defaults to false. */
  terminalEnabled: boolean;
  /** Free-form labels admin attaches. */
  labels: Record<string, string>;
  lastHeartbeatAt: Date | null;
  lastEventSequence: number;
  agentVersion: string | null;
  /**
   * Hash of the machine key: a secret the agent creates once and keeps in its state directory. It identifies the
   * machine across reinstalls, whatever its name or hostname; unique per tenant. Null until an agent that has one
   * enrols or heartbeats.
   */
  machineKeyHash?: string | null;
  /** When the host was deleted (status `archived`, waiting for its agent's decommission). */
  archivedAt?: Date | null;
  createdBy: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export type GpuHostConnectionMode = 'direct' | 'gateway' | 'relay';

export interface IGpuHostConnection {
  mode: GpuHostConnectionMode;
  /**
   * Base URL of the agent gateway as the console must call it: a tunnel
   * (ngrok, Cloudflare, Tailscale), an HTTPS name, a reverse proxy. Null =
   * `http://<serviceAddress>:<gatewayPort>`.
   */
  endpointUrl: string | null;
  /** Gateway port the agent reported; null when the agent has no gateway. */
  gatewayPort: number | null;
  /** Gateway secret (signs per-deployment tokens), encrypted with encryptObject. */
  gatewaySecretEnc: string | null;
  /** Hex SHA-256 of the gateway secret, to notice a rotation on the agent. */
  gatewaySecretSha256: string | null;
}

export type GpuSliceKind = 'full-gpu' | 'mig';

export interface IGpuSlice {
  _id?: string;
  tenantId: string;
  hostId: string;
  /** UUID from nvidia-smi (GPU UUID for full-gpu, MIG UUID for mig slices). */
  uuid: string;
  gpuUuid: string;
  migGiId: number | null;
  migCiId: number | null;
  kind: GpuSliceKind;
  profile: string | null;
  memoryMiB: number;
  /**
   * Deployment ids currently bound to this slice. A slice can host more than
   * one deployment at once (e.g. several small models sharing one GPU/MIG
   * partition) — capacity/VRAM budgeting across members is the operator's
   * responsibility, the console does not enforce it.
   */
  assignedDeploymentIds: string[];
  createdAt?: Date;
  updatedAt?: Date;
}

/** `mlx` = native process on Apple Silicon (Metal GPU); the others are Docker containers. */
export type LlmDeploymentRuntime = 'vllm' | 'tgi' | 'ollama' | 'mlx' | 'custom';

export type LlmDeploymentDesiredState = 'running' | 'stopped';

export type LlmDeploymentActualState =
  | 'pending'
  | 'pulling'
  | 'starting'
  | 'healthy'
  | 'unhealthy'
  | 'stopped'
  | 'failed'
  | 'draining'
  | 'removing';

/** What a deployment is fetching before it can start. */
export type LlmDeploymentPullPhase = 'preparing-runtime' | 'pulling-image' | 'downloading-weights';

/** The agent's last progress report while a deployment is `pulling`. */
export interface ILlmDeploymentPullProgress {
  phase: LlmDeploymentPullPhase;
  /** 0–100; null while the total size is unknown. */
  percent: number | null;
  bytesDownloaded: number;
  bytesTotal: number | null;
  /** Free-form status line from the agent ("Downloading model weights", a docker layer status…). */
  status: string;
  /** When the agent measured it. */
  reportedAt: Date;
}

/**
 * The ordered whole GPUs of one host that a single deployment is spread over. Stored as one JSON column; absent or
 * null = the deployment uses the one GPU named by `ILlmDeployment.sliceUuid`.
 */
export interface ILlmDeploymentGpuGroup {
  /** Whole-GPU slice UUIDs on the deployment's host, in rank order. The first one equals `ILlmDeployment.sliceUuid`. */
  sliceUuids: string[];
  /** Tensor-parallel size. */
  tensorParallelSize: number;
  /** Pipeline-parallel size (1 where the runtime has no pipeline mode). `tensorParallelSize * pipelineParallelSize` equals the member count. */
  pipelineParallelSize: number;
  /** Private shared memory of the container, MiB. Absent = the agent's default for a group. */
  shmSizeMiB?: number;
  /** True: the member GPUs are claimed whole. False: other deployments may share them. Absent = true. */
  exclusive?: boolean;
}

/** What a Device Center deployment serves: decides the Model Hub category it is published under. */
export type LlmDeploymentModality = 'llm' | 'embedding' | 'rerank' | 'stt' | 'tts' | 'ocr' | 'decision' | 'moderation';

export interface ILlmDeployment {
  _id?: string;
  tenantId: string;
  /**
   * What the deployment serves. Chosen at deploy time (defaulted from the model library entry). Absent on a
   * deployment created before the field existed: read it with `resolveDeploymentModality`, never directly.
   */
  modality?: LlmDeploymentModality | null;
  /** Stable UUID, used as the docker container name suffix. */
  id: string;
  /**
   * Project the auto-published Model Hub Provider/Model rows should belong
   * to. Chosen by the operator at deploy time. `null` for deployments
   * created before this field existed — those fall back to the tenant's
   * default project when auto-published.
   */
  projectId: string | null;
  hostId: string;
  /** Slice UUID this deployment is pinned to. May be null when draining for MIG reconfig. With a `gpuGroup`: its first member. */
  sliceUuid: string | null;
  /**
   * The GPUs the deployment is spread over, when it uses more than one. Absent or null = the single GPU `sliceUuid`
   * (every deployment from before the field). Read it through the group helpers, never directly.
   */
  gpuGroup?: ILlmDeploymentGpuGroup | null;
  name: string;
  runtime: LlmDeploymentRuntime;
  image: string;
  modelName: string;
  args: string[];
  env: Record<string, string>;
  port: number;
  healthPath: string;
  volumes: Array<{
    hostPath: string;
    containerPath: string;
    readOnly?: boolean;
  }>;
  restart: 'no' | 'on-failure' | 'always' | 'unless-stopped';
  desiredState: LlmDeploymentDesiredState;
  actualState: LlmDeploymentActualState;
  /** Container id from the agent's last report. */
  containerId: string | null;
  lastHealthyAt: Date | null;
  lastError: string | null;
  /**
   * When healthy, the console auto-registers an `IInferenceServer` pointing at
   * this deployment. Storing the key here lets us tear it back down on stop.
   */
  inferenceServerKey: string | null;
  /**
   * Download progress of the current pull (runtime, image, model weights).
   * Absent outside a pull: set from the agent's progress events, cleared on
   * every state change.
   */
  pullProgress?: ILlmDeploymentPullProgress | null;
  /**
   * Lifecycle generation: raised by one atomic write together with every
   * change of intent (start/restart, stop, delete). The commands of a change
   * carry it, and only those of the current generation are acted on.
   * Absent (0) on a deployment that has not changed since it was created.
   */
  generation?: number;
  /**
   * The agent incarnation (the host's `agentTokenVersion` when the agent authenticated) whose report last wrote the
   * deployment. A report of an older incarnation never overwrites one of a newer. Absent until an agent report.
   */
  agentIncarnation?: number;
  createdBy: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * The guard of an atomic lifecycle change: it applies only while the
 * deployment is in these states.
 */
export interface LlmDeploymentTransitionGuard {
  /** Refused while the deployment is in this state (e.g. 'removing'). */
  notActualState?: LlmDeploymentActualState;
  /** Applies only while the deployment should be in this state. */
  desiredState?: LlmDeploymentDesiredState;
}

/**
 * The guard of an agent's report on a deployment, checked in the same write: the deployment runs on the reporting
 * host, and no report of a newer agent incarnation has written it.
 */
export interface LlmDeploymentAgentReportGuard {
  hostId: string;
  /** The reporting agent's incarnation (its host's `agentTokenVersion` when it authenticated). */
  incarnation: number;
  /** Refused while the deployment is in this state (e.g. 'removing'). */
  notActualState?: LlmDeploymentActualState;
  /** Applies only while the deployment is in one of these states. */
  actualStateIn?: LlmDeploymentActualState[];
}

export type DeviceCenterCommandStatus =
  | 'pending'
  | 'delivered'
  | 'completed'
  | 'failed';

export interface IDeviceCenterCommand {
  _id?: string;
  tenantId: string;
  id: string;
  hostId: string;
  kind: string;
  payload: Record<string, unknown>;
  status: DeviceCenterCommandStatus;
  attempts: number;
  lastError: string | null;
  issuedAt: Date;
  deliveredAt: Date | null;
  completedAt: Date | null;
  /** Optional reference back to the entity being mutated (deployment id, gpuUuid…). */
  resourceRef: string | null;
  /**
   * For a deployment's lifecycle commands: the deployment's `generation`
   * the command was queued for. Null for every other command.
   */
  generation?: number | null;
  createdBy: string;
}

export interface IDeviceCenterEvent {
  _id?: string;
  tenantId: string;
  hostId: string;
  sequence: number;
  kind: string;
  occurredAt: Date;
  payload: Record<string, unknown>;
  createdAt?: Date;
}

export type AgentDistributionMode = 'console-served' | 'external-url';

// ── LLM pool (load-balanced multi-host deployment) ───────────────────────

export type LlmPoolAlgorithm =
  | 'round-robin'
  | 'least-busy'
  | 'weighted-static'
  | 'random';
export type LlmPoolStatus = 'active' | 'disabled';

export interface ILlmPool {
  _id?: string;
  tenantId: string;
  /** Pool key — used in the proxy URL: /api/internal/gpu-pool/<key>/v1/*. */
  key: string;
  name: string;
  description: string | null;
  /** Model identifier this pool serves (HF repo id or library id). */
  modelName: string;
  /** Library id when the pool was created from the catalog; null for custom. */
  modelLibraryId: string | null;
  algorithm: LlmPoolAlgorithm;
  status: LlmPoolStatus;
  /** Deployment ids that are members of this pool. Maintained by the ingestor. */
  deploymentIds: string[];
  /** Optional weights for weighted-static; keyed by deploymentId. */
  weights: Record<string, number>;
  /** Once auto-registration runs, these are the records the pool published. */
  providerKey: string | null;
  modelKey: string | null;
  /**
   * The Model Hub project every publication of the pool (its provider, model and decision model, and the provider's
   * token) lives in, bound before the first of them is written. Sticky: a failed publication keeps it, and only an
   * unpublish (`releaseLlmPoolPublicationProject`) releases it; otherwise written only by
   * `claimLlmPoolPublicationProject`. Null or absent while unbound (a pool published before the binding existed is
   * bound to the project its rows live in on its next publication).
   */
  publicationProjectId?: string | null;
  /**
   * Which publication the binding is: a new value each time an unbound pool is bound, kept while it stays bound, and
   * written into the metadata of every Model Hub row the publication makes. Removing a publication touches only rows
   * that carry its value (or none, made before it existed), and releases the binding only while it still has it, so a
   * removal that read the pool before the pool was published again leaves the new publication alone. Written only by
   * `claimLlmPoolPublicationProject` and `releaseLlmPoolPublicationProject`; null or absent while unbound.
   */
  publicationGeneration?: string | null;
  /**
   * `unpublishing` from the moment an unpublish starts removing the publication's rows until it releases the binding;
   * null or absent otherwise. It has no expiry: while it is set nothing publishes the pool or makes a missing row again
   * (the binding is refused, and a publication's final write is conditional on its absence), and an unpublish that
   * stopped half way is finished by the next one. Written only by `markLlmPoolUnpublishing` and
   * `releaseLlmPoolPublicationProject`.
   */
  publicationState?: 'unpublishing' | null;
  /**
   * Who may change the pool's publication now, and until when: publishing (which also makes a missing row again) and
   * unpublishing take it before they read the publication, so they seldom interleave, on any instance. `owner` is a
   * random value of the holder; once `until` has passed, anyone may take it. Correctness does not rest on it: the
   * writes that decide the publication are conditional on the publication itself (`publicationGeneration`,
   * `publicationState`). Written only by `acquireLlmPoolPublicationLease`, `renewLlmPoolPublicationLease` and
   * `releaseLlmPoolPublicationLease`; null or absent while free.
   */
  publicationLease?: { owner: string; until: Date } | null;
  createdBy: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IDeviceCenterSettings {
  _id?: string;
  tenantId: string;
  /** SHA-256 hash of the tenant-wide fleet registration token. */
  fleetTokenHash: string | null;
  fleetTokenRotatedAt: Date | null;
  fleetTokenRotatedBy: string | null;
  agentDistributionMode: AgentDistributionMode;
  /** Used when mode === 'external-url'; supports {{platform}} placeholder. */
  agentDistributionExternalUrlTemplate: string | null;
  terminalSessionTtlSeconds: number;
  /**
   * Encrypted Hugging Face access token, auto-injected as
   * HUGGING_FACE_HUB_TOKEN/HF_TOKEN into vLLM/TGI/Ollama deployments so
   * gated/private model repos can be pulled without per-deployment setup.
   */
  huggingFaceTokenEnc: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * One `nvidia-smi` reading for one physical GPU on one host, recorded at a
 * throttled cadence (see recordGpuHostMetrics in hostService.ts) so history
 * charts have reasonable resolution without unbounded row growth.
 */
export interface IGpuHostMetrics {
  _id?: string;
  tenantId: string;
  hostId: string;
  /** Physical GPU UUID — matches IGpuSlice.gpuUuid. */
  gpuUuid: string;
  gpuIndex: number;
  timestamp: Date;
  utilizationGpuPercent: number | null;
  utilizationMemoryPercent: number | null;
  memoryUsedMiB: number | null;
  memoryTotalMiB: number | null;
  temperatureC: number | null;
  powerDrawW: number | null;
  powerLimitW: number | null;
  createdAt?: Date;
}

/** One GPU's readings in one time bucket, averaged by the database: averages of the readings that have a value (null when none has). */
export interface GpuHostMetricsBucket {
  gpuUuid: string;
  gpuIndex: number;
  /** Start of the bucket, epoch ms. */
  bucketMs: number;
  /** Readings in the bucket, with or without values. */
  samples: number;
  utilizationGpuPercent: number | null;
  utilizationMemoryPercent: number | null;
  memoryUsedMiB: number | null;
  memoryTotalMiB: number | null;
  temperatureC: number | null;
  temperatureMaxC: number | null;
  powerDrawW: number | null;
  powerLimitW: number | null;
}

// =====================================================================
// Agent Runtime Sandbox
//
// A self-contained subsystem, independent of the Device Center types above.
// Tables are prefixed `sandbox_` and share nothing with device-center/cluster.
// =====================================================================

export type SandboxRunnerStatus =
  | 'pending'
  | 'online'
  | 'offline'
  | 'pending_claim';

/** A DinD (later K8s) compute node that runs sandbox containers. */
export interface ISandboxRunner {
  id: string;
  tenantId: string;
  name: string;
  status: SandboxRunnerStatus;
  labels: Record<string, string>;
  /** Free-form node inventory: cpu/ram/disk + supported runtime classes. */
  inventory: Record<string, unknown> | null;
  agentTokenHash: string | null;
  agentTokenVersion: number;
  registrationTokenHash: string | null;
  registrationTokenExpiresAt: Date | null;
  lastSeenAt: Date | null;
  /** Watermark of the last applied event sequence (replay protection). */
  lastEventSequence: number;
  terminalEnabled: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** Reusable, admin-defined sandbox recipe. */
export interface ISandboxTemplate {
  id: string;
  tenantId: string;
  projectId: string | null;
  key: string;
  name: string;
  description: string | null;
  baseImage: string;
  /** SandboxRuntimeKind from the wire protocol. */
  runtime: string;
  /** SandboxIsolation: runc | gvisor | kata. */
  isolation: string;
  resources: Record<string, unknown>;
  /**
   * Legacy plaintext env. No longer written: the EE sandbox services seal the
   * map into `envSealed` and clear this field. Kept optional so rows written
   * before sealing can still be read (and sealed on first service read).
   */
  env?: Record<string, string>;
  /** Encrypted env map (`encryptObject`). Values are write-only for API clients. */
  envSealed?: string | null;
  /** Names of the sealed env vars (not secret), for display and PATCH semantics. */
  envKeys?: string[];
  /** Variables taken from config items, resolved at each launch in the sandbox's project. Not secret (ids only). */
  envRefs?: Record<string, IConfigValueRef> | null;
  /** Whole config groups bound to the env, resolved at each launch; a variable set by name wins. */
  groupRefs?: IConfigGroupRef[] | null;
  entrypoint: string[] | null;
  toolboxPort: number;
  previewPorts: Array<Record<string, unknown>>;
  volumeMounts: Array<Record<string, unknown>>;
  /** Idle window (seconds) before reaping a sandbox of this template; null = use the tenant/config default. */
  idleReapSeconds: number | null;
  /** Number of pre-started "warm" sandboxes kept ready for instant launch (0/null = off). */
  warmPoolSize: number | null;
  /**
   * Template Studio (jail mode only): the sandbox-host template-store
   * key/version this template's instances actually boot their rootfs from,
   * set automatically when a builder instance is promoted (see
   * instanceService.promoteInstanceToTemplate). Every instance created from
   * this template inherits it via resolveSpec — no per-instance selection
   * needed. null/absent = boot from the seed rootfs as usual.
   */
  studioTemplateKey?: string | null;
  studioTemplateVersion?: number | null;
  enabled: boolean;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export type SandboxInstanceState =
  | 'pending'
  | 'creating'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'failed'
  | 'deleted';

export type SandboxDesiredState = 'running' | 'stopped' | 'deleted';

/**
 * A running (or desired) sandbox container.
 *
 * Carries the usage attribution envelope (userId/apiTokenId/actorType),
 * stamped at creation/claim time so the stop-time usage rollup can attribute
 * runtime to the owner even when the lifecycle transition is system-initiated
 * (idle reaper). `createdBy` predates the envelope and remains the raw caller
 * label (dashboard userId, or markers like 'api-token' / 'system:warm').
 */
export interface ISandboxInstance extends IUsageAttributionFields {
  id: string;
  tenantId: string;
  projectId: string | null;
  templateId: string;
  runnerId: string | null;
  name: string;
  containerId: string | null;
  /**
   * The concrete image this instance was launched from. Set when the instance
   * was created from a snapshot/fork (the captured image) instead of the plain
   * template base. Persisted so every later lifecycle rebuild (start after
   * stop, boot redrive, volume attach) relaunches from the SAME image — without
   * it, `resolveSpec` silently falls back to `template.baseImage`, which for a
   * snapshot-restored sandbox swaps it to a bare base image (the meeting-bot
   * "snapshot rot" failure: Xvfb/PulseAudio/deps vanish). null = use the base.
   */
  imageRef?: string | null;
  desiredState: SandboxDesiredState;
  actualState: SandboxInstanceState;
  volumeId: string | null;
  toolboxPort: number | null;
  previewPorts: Array<Record<string, unknown>>;
  isolation: string;
  /**
   * Ordinary read-only sandbox vs. Template Studio's writable builder
   * instance (jail mode only — see docs/notes/sandbox-jail-mode-plan.md
   * §7). Always 'runtime' for docker-mode instances. Defaults to
   * 'runtime' when absent so existing rows don't need a migration to stay
   * valid.
   */
  class?: 'runtime' | 'builder';
  /**
   * Template Studio (sandbox-host) key/version this instance was launched
   * from, when it isn't the baked-in seed rootfs. Absent for docker-mode
   * instances and for jail instances launched from the seed. Persisted so
   * boot redrive/restart relaunches from the same rootfs.
   */
  studioTemplateKey?: string | null;
  studioTemplateVersion?: number | null;
  /** Legacy plaintext per-instance env (see `ISandboxTemplate.env`). */
  env?: Record<string, string>;
  /** Encrypted per-instance env map; decrypted only when the container is launched. */
  envSealed?: string | null;
  /** Names of the sealed env vars (not secret). */
  envKeys?: string[];
  /** Variables taken from config items, resolved at each launch in this sandbox's project; override the template's. */
  envRefs?: Record<string, IConfigValueRef> | null;
  /** Whole config groups bound to this sandbox's env, resolved at each launch; a variable set by name wins. */
  groupRefs?: IConfigGroupRef[] | null;
  /**
   * How the launch values reach the sandbox, fixed when it is created. 'file': written after each start to a
   * memory-only file inside the sandbox that console commands read, so the container or pod definition holds
   * none of them. 'legacy' (or absent, rows from before): set on the container or pod definition at launch.
   */
  envDelivery?: 'file' | 'legacy' | null;
  /**
   * Persistent sandbox: the control plane keeps it alive across node/daemon
   * failures (boot reconcile recreates the container and re-mounts the same
   * volume) and exempts it from the idle reaper. Ephemeral boxes (`false`) are
   * reaped on idle and not recreated.
   */
  persist: boolean;
  /** Block all outbound network access from the sandbox container. */
  blockNetwork: boolean;
  /**
   * Port preview enabled for this sandbox. When false, the preview proxy (and
   * share links) refuse access regardless of running state. Defaults to true.
   */
  previewEnabled?: boolean;
  /**
   * Allow public (session-less, signed share-link) preview access. When false,
   * preview is private — reachable only through the authenticated proxy (login).
   * Public links additionally require SANDBOX_PREVIEW_SECRET. Defaults to false.
   */
  previewPublic?: boolean;
  /**
   * Stop this instance after this many seconds without activity — applies
   * even to a persistent instance (which the tenant-wide idle reap skips).
   * Set by agents whose sandbox is serving a preview: the machine must
   * outlive the reply that issued the link, but not forever. Null/absent =
   * the tenant-wide rules alone.
   */
  idleStopSeconds?: number | null;
  /** Per-instance resource limit override ({cpuCores,memoryMb,diskMb,pids}); null = use the template's. */
  resources: Record<string, unknown> | null;
  /** True while this is an unassigned pre-warmed pool container (hidden from users). */
  warm: boolean;
  /** Which warm pool this belongs to: `template:<id>` or `snapshot:<id>` (null when not pooled). */
  warmKey: string | null;
  lastError: string | null;
  lastActivityAt: Date | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export type SandboxCommandStatus =
  | 'pending'
  | 'delivered'
  | 'completed'
  | 'failed';

export interface ISandboxCommand {
  id: string;
  tenantId: string;
  runnerId: string;
  instanceId: string | null;
  kind: string;
  payload: Record<string, unknown>;
  status: SandboxCommandStatus;
  attempts: number;
  lastError: string | null;
  issuedAt: Date;
  deliveredAt: Date | null;
  completedAt: Date | null;
  createdBy: string;
}

export interface ISandboxEvent {
  id: string;
  tenantId: string;
  runnerId: string;
  sequence: number;
  kind: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
  receivedAt: Date;
}

export type SandboxStorageProviderKind = 'azure-blob' | 's3' | 'local';

/**
 * Persistent volume backed by object storage. Volumes are created from a file
 * **bucket** (see `bucketKey`): the bucket's storage provider supplies the
 * concrete object-store coordinates (`provider`/`container`) and credentials,
 * so the volume rides the same proven storage layer as the files module. The
 * agent mounts it live via FUSE; the console can read/write objects under
 * `prefix` directly through the bucket's provider runtime (no container needed).
 */
export interface ISandboxVolume {
  id: string;
  tenantId: string;
  projectId: string | null;
  name: string;
  provider: SandboxStorageProviderKind;
  /** Azure Blob container or S3 bucket. */
  container: string;
  prefix: string;
  /** File-bucket this volume is backed by (resolves provider + credentials). */
  bucketKey: string | null;
  sizeBytes: number | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

/** What a snapshot captures and where it lives. */
export type SandboxSnapshotKind = 'snapshot' | 'backup';

/** Lifecycle of a snapshot as it is committed and (optionally) exported. */
export type SandboxSnapshotStatus =
  | 'committing'
  | 'exporting'
  | 'ready'
  | 'failed';

/**
 * A point-in-time capture of a sandbox container filesystem (`docker commit`).
 * A `snapshot` lives only as a local image on its runner; a `backup` has also
 * been exported to object storage so it survives the runner and can be
 * re-imported elsewhere. Snapshots are the primitive behind resume, fork and
 * file-level backup.
 */
export interface ISandboxSnapshot {
  id: string;
  tenantId: string;
  projectId: string | null;
  /** Source instance (may have been deleted since the snapshot was taken). */
  instanceId: string | null;
  /** Template the source used; needed to rebuild a spec on restore/fork. */
  templateId: string | null;
  /** Runner holding the local image (null once only the export remains). */
  runnerId: string | null;
  name: string;
  description: string | null;
  kind: SandboxSnapshotKind;
  /** Local docker image tag/ref the snapshot was committed to. */
  imageRef: string;
  /** Storage location of the exported image tarball (when kind='backup'). */
  storageProvider: SandboxStorageProviderKind | null;
  storageContainer: string | null;
  storageKey: string | null;
  /** Source volume captured alongside the image (for fork volume copy). */
  volumeId: string | null;
  /** Network policy captured at snapshot time; launches from here default to it. */
  blockNetwork: boolean;
  /** Resource override captured at snapshot time ({cpuCores,memoryMb,diskMb}); null = template's. */
  resources: Record<string, unknown> | null;
  /** Pre-started "warm" sandboxes kept ready to resume from this snapshot (0/null = off; only for volume-less snapshots). */
  warmPoolSize: number | null;
  /**
   * The source sandbox's delivery mode. A 'file' sandbox's image holds no launch values, so the snapshot carries
   * them for restores and forks: its own sealed env and Config references (resolved again at each launch).
   */
  envDelivery?: 'file' | 'legacy' | null;
  envSealed?: string | null;
  envKeys?: string[];
  envRefs?: Record<string, IConfigValueRef> | null;
  groupRefs?: IConfigGroupRef[] | null;
  sizeBytes: number | null;
  status: SandboxSnapshotStatus;
  lastError: string | null;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ISandboxSettings {
  id: string;
  tenantId: string;
  fleetTokenHash: string | null;
  terminalSessionTtlSeconds: number;
  defaultStorageProvider: string | null;
  defaultIsolation: string | null;
  idleReapSeconds: number;
  /**
   * Per-project default resource limits for new sandboxes, keyed by projectId.
   * Each value is a partial `{cpuCores,memoryMb,diskMb,pids}`. Falls back to the
   * platform default (SANDBOX_DEFAULT_*) and is clamped to the hard cap
   * (SANDBOX_MAX_*). Empty/absent = use the platform default for every project.
   */
  projectResourceDefaults?: Record<string, Record<string, number>> | null;
  createdAt: Date;
  updatedAt: Date;
}

// ── OCR jobs (persistent container + per-file extraction) ──────────────────

/**
 * An OCR Job is a persistent "container": it holds the extraction rules
 * (models, outputs, schema), a storage area (bucket + prefix) and an optional
 * callback. Files are sent to it over time; each file becomes an item that is
 * processed independently via per-item queue fan-out.
 */
export type OcrJobStatus = 'active' | 'paused' | 'archived';

export type OcrJobItemStatus = 'pending' | 'running' | 'succeeded' | 'failed';

/** Which outputs to collect per file. `full_text` is always produced. */
export type OcrOutputKind = 'full_text' | 'summary' | 'structured';

/** Per-file delivery mode when sending files to a job. */
export type OcrJobMode = 'sync' | 'async';

/** Per-file webhook events plus the job-level completion signal. */
export type OcrJobWebhookEvent =
  | 'item.succeeded'
  | 'item.failed'
  | 'job.completed';

export type OcrJobItemCallbackStatus = 'delivered' | 'failed' | 'skipped';

/**
 * Per-item input source. `bucket` references a Document Store object (the
 * default at scale); `inline` carries base64 bytes (small/ad-hoc); `url`
 * points at a remote file.
 */
export type OcrJobItemSource =
  | { kind: 'inline'; data: string; fileName?: string; contentType?: string }
  | { kind: 'bucket'; bucketKey: string; objectKey: string }
  | { kind: 'url'; url: string; contentType?: string };

export interface IOcrJob extends IUsageAttributionFields {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  name?: string;
  status: OcrJobStatus;
  // ── Storage (files land here) ──
  /** File bucket key where uploaded documents are stored. */
  bucketKey: string;
  /** Prefix namespacing this job's files (e.g. `ocr-jobs/<id>/`). */
  prefix?: string;
  // ── Rules ──
  /** Registered model key with category 'ocr'. */
  ocrModelKey: string;
  /** Registered LLM model key; required when outputs include summary/structured. */
  llmModelKey?: string;
  outputs: OcrOutputKind[];
  /** Optional free-text instruction (or stored prompt) used for summarization. */
  summaryPrompt?: string;
  /** JSON schema passed to the LLM as response_format for structured extraction. */
  structuredSchema?: Record<string, unknown>;
  language?: string;
  features?: string[];
  /** Max PDF pages to rasterize for VLM OCR; 0/undefined = unlimited. */
  pdfMaxPages?: number;
  // ── Callback ──
  callbackUrl?: string;
  callbackSecret?: string;
  callbackEvents?: OcrJobWebhookEvent[];
  // ── Running aggregates ──
  itemsTotal: number;
  itemsProcessed: number;
  itemsFailed: number;
  usageInputTokens?: number;
  usageOutputTokens?: number;
  usageTotalTokens?: number;
  usagePages?: number;
  /** Token/cost split by stage for detailed usage reporting. */
  usageOcrTokens?: number;
  usageLlmTokens?: number;
  costOcr?: number;
  costLlm?: number;
  costTotal?: number;
  costCurrency?: string;
  lastItemAt?: Date;
  metadata?: Record<string, unknown>;
  createdBy: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IOcrJobItemResult {
  fullText?: string;
  summary?: string;
  structured?: Record<string, unknown>;
  pages?: number;
  /**
   * The model steps whose reply was cut off at the output limit. Present only when one was: the item still
   * succeeded, but that part is incomplete (a cut-off `structured` reply is stored unparsed, as `{_raw, _truncated}`;
   * 'ocr' = at least one page of a VLM transcription was cut off).
   */
  truncated?: Array<'ocr' | 'summary' | 'structured'>;
}

export interface IOcrJobItem {
  _id?: ObjectId | string;
  tenantId: string;
  jobId: string;
  index: number;
  source: OcrJobItemSource;
  fileName?: string;
  status: OcrJobItemStatus;
  result?: IOcrJobItemResult;
  usage?: {
    ocr?: Record<string, unknown>;
    llm?: Record<string, unknown>;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    pages?: number;
  };
  costTotal?: number;
  costCurrency?: string;
  callbackStatus?: OcrJobItemCallbackStatus;
  errorMessage?: string;
  startedAt?: Date;
  endedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Atomic aggregate increments applied to a job as items complete. */
export interface OcrJobAggregateDelta {
  itemsTotal?: number;
  itemsProcessed?: number;
  itemsFailed?: number;
  usageInputTokens?: number;
  usageOutputTokens?: number;
  usageTotalTokens?: number;
  usagePages?: number;
  usageOcrTokens?: number;
  usageLlmTokens?: number;
  costOcr?: number;
  costLlm?: number;
  costTotal?: number;
}

// ── Batch API (OpenAI-compatible async bulk inference) ─────────────────────

/**
 * A Batch is a one-shot bulk inference job: a set of chat-completion or
 * embedding requests submitted together (inline or as a JSONL file in a
 * Document Store bucket) and executed asynchronously via per-item queue
 * fan-out. Mirrors the OpenAI `/v1/batches` lifecycle.
 */
export type BatchJobStatus =
  | 'validating'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'cancelling'
  | 'cancelled';

/** Target route each line of the batch is executed against. */
export type BatchJobEndpoint = '/v1/chat/completions' | '/v1/embeddings';

export type BatchJobItemStatus =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'cancelled';

/** Reference to a JSONL object in a Document Store bucket. */
export interface BatchFileRef {
  bucketKey: string;
  objectKey: string;
}

export interface IBatchJob extends IUsageAttributionFields {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  endpoint: BatchJobEndpoint;
  status: BatchJobStatus;
  /** Informational (OpenAI compat); items run as soon as workers are free. */
  completionWindow?: string;
  /** Where the input JSONL came from (absent for inline submissions). */
  inputFile?: BatchFileRef;
  /**
   * Output JSONL destination. `bucketKey` is set at submission when the
   * caller requested a file; `objectKey` is filled in by the finalizer.
   */
  outputFile?: { bucketKey: string; objectKey?: string };
  /** Batch-level failure reason (validation/finalization errors). */
  errorMessage?: string;
  itemsTotal: number;
  itemsSucceeded: number;
  itemsFailed: number;
  itemsCancelled: number;
  usageInputTokens: number;
  usageOutputTokens: number;
  usageTotalTokens: number;
  metadata?: Record<string, unknown>;
  createdBy: string;
  startedAt?: Date;
  completedAt?: Date;
  cancelledAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IBatchJobItem {
  _id?: ObjectId | string;
  tenantId: string;
  batchId: string;
  /** Original line position in the submitted input (0-based). */
  index: number;
  /** Caller-supplied correlation id (OpenAI `custom_id`). */
  customId?: string;
  /** Request body of this line (chat-completion or embedding payload). */
  requestBody: Record<string, unknown>;
  status: BatchJobItemStatus;
  /** HTTP-equivalent status of the executed request (200 on success). */
  responseStatusCode?: number;
  responseBody?: Record<string, unknown>;
  /** The chat completion's finish reason (`stop`, `length` ...), recorded for a succeeded chat item that has one. */
  finishReason?: string;
  /**
   * The reply was cut off at the output limit (`finishReason` says `length` / `max_tokens`). The item is still
   * `succeeded` - the text it has is returned - but it is incomplete. Present only when true.
   */
  truncated?: boolean;
  errorMessage?: string;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    /** Subsets of inputTokens (cache read / cache write) and of outputTokens (reasoning). */
    cachedInputTokens?: number;
    cachedWriteTokens?: number;
    reasoningTokens?: number;
  };
  startedAt?: Date;
  endedAt?: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Atomic aggregate increments applied to a batch as items complete. */
export interface BatchJobAggregateDelta {
  itemsTotal?: number;
  itemsSucceeded?: number;
  itemsFailed?: number;
  itemsCancelled?: number;
  usageInputTokens?: number;
  usageOutputTokens?: number;
  usageTotalTokens?: number;
}

// ── Realtime API (named realtime models + session logs) ────────────────────

/**
 * A Realtime Model is a named, reusable session preset: which chat model or
 * agent answers, which STT model transcribes the user's audio, which TTS
 * model and voice speak the answers, plus turn detection, first message and
 * telephony settings. Clients connect with `?model=<key>` and get the whole
 * bundle.
 */
export type RealtimeModelStatus = 'active' | 'disabled';

export interface IRealtimeModel {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  /** Stable identifier clients connect with (`?model=<key>`). */
  key: string;
  name: string;
  description?: string;
  status: RealtimeModelStatus;
  /** Chat model key responses are generated with (unless `agentKey` is set). */
  chatModelKey?: string;
  /** Agent key responses are generated with (takes precedence over `chatModelKey`). */
  agentKey?: string;
  instructions?: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** STT model key for user audio (optional — text-only otherwise). */
  sttModelKey?: string;
  /** TTS model key; when set, responses are also synthesized to audio. */
  ttsModelKey?: string;
  voice?: string;
  /**
   * Filler line announced (emitted as an event and, when TTS is configured,
   * spoken) the first time the agent starts calling tools within a response,
   * e.g. "Bir saniye, kontrol ediyorum…". Only meaningful with `agentKey`.
   */
  toolStatusMessage?: string;
  /**
   * Play a soft, procedurally generated "waiting" sound through the audio
   * output while the agent runs tools, until the answer audio is ready
   * (default false). Independent of (and combinable with) `toolStatusMessage`.
   */
  toolWaitAudio?: boolean;
  // ── Voice engine ──
  /**
   * Server-side turn detection. `null` = manual commit (protocol
   * `turn_detection: null`); unset = engine default (semantic_vad).
   */
  turnDetection?: RealtimeTurnDetectionSettings | null;
  /** `batch` = speculative batch STT (default); `streaming` when the STT provider supports it. */
  sttMode?: RealtimeSttMode;
  /** STT language hint (BCP-47, e.g. `tr`, `en-US`). */
  sttLanguage?: string;
  /**
   * STT vocabulary / spelling hints (brand and product names, jargon), passed
   * to the transcription model as its prompt (session `transcriptionPrompt`).
   */
  sttPrompt?: string;
  /** Who talks first when a session starts (default `user`). */
  firstSpeaker?: RealtimeFirstSpeaker;
  /** What the agent says first. */
  firstMessage?: RealtimeFirstMessageSettings;
  /** first_speaker=user: greet anyway after this much silence (ms). */
  waitForUserMs?: number;
  /** Continuous speech needed before barge-in cancels the response (ms). */
  interruptMinMs?: number;
  /** Agent version used for `agentKey` (default `published`, falls back to draft). */
  agentVersion?: RealtimeAgentVersion;
  /** Output audio format (`pcm16` default, `g711_ulaw`, `g711_alaw`). */
  outputAudioFormat?: string;
  /** Telephony defaults (Twilio connection, caller id, inbound routing). */
  telephony?: RealtimeTelephonySettings;
  metadata?: Record<string, unknown>;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Preset form of the protocol v2 `turn_detection` block (camelCase). */
export interface RealtimeTurnDetectionSettings {
  type: 'semantic_vad' | 'server_vad';
  /** VAD speech probability threshold (0..1). */
  threshold?: number;
  prefixPaddingMs?: number;
  minSpeechMs?: number;
  silenceDurationMs?: number;
  maxTurnSilenceMs?: number;
  /** Smart Turn probability threshold (0..1). */
  semanticThreshold?: number;
  eagerness?: 'low' | 'medium' | 'high' | 'auto';
  interruptMinMs?: number;
  maxUtteranceMs?: number;
  /** Auto `response.create` after a detected turn (default true). */
  createResponse?: boolean;
  /** Barge-in cancels the in-flight response (default true). */
  interruptResponse?: boolean;
}

export type RealtimeSttMode = 'batch' | 'streaming';
export type RealtimeFirstSpeaker = 'agent' | 'user';
export type RealtimeFirstMessageMode = 'none' | 'static' | 'generate';
export type RealtimeAgentVersion = 'published' | 'draft' | number;

export interface RealtimeFirstMessageSettings {
  mode: RealtimeFirstMessageMode;
  /** static: spoken verbatim ({{var}} templated). */
  text?: string;
  /** generate: hidden user turn the agent answers ({{var}} templated). */
  instructions?: string;
  /** false protects the greeting from barge-in (default true). */
  interruptible?: boolean;
}

export interface RealtimeTelephonySettings {
  /** Telephony connection (Twilio account) key. */
  connectionKey?: string;
  /** Default caller id for outbound calls (E.164). */
  fromNumber?: string;
  /** Accept inbound calls routed to this preset. */
  inboundEnabled?: boolean;
  /** Who talks first on outbound calls (default `user`). */
  outboundFirstSpeaker?: RealtimeFirstSpeaker;
}

export type RealtimeSessionTransport = 'websocket' | 'twilio';
/**
 * `pending` = an outbound call was placed but its media stream has not
 * connected yet (the row is created before the WebSocket exists).
 */
export type RealtimeSessionLogStatus = 'pending' | 'active' | 'ended' | 'error';

export type RealtimeCallStatus =
  | 'queued'
  | 'ringing'
  | 'in-progress'
  | 'completed'
  | 'busy'
  | 'no-answer'
  | 'failed'
  | 'canceled';

/** Telephony call attached to a realtime session. */
export interface RealtimeCallInfo {
  provider: 'twilio';
  direction: 'inbound' | 'outbound';
  callSid?: string;
  streamSid?: string;
  from?: string;
  to?: string;
  status?: RealtimeCallStatus;
  answeredBy?: string;
  durationSec?: number;
  connectionKey?: string;
}

/** Per-turn latency breakdown (ms), mirrored by the `response.metrics` event. */
export interface RealtimeTurnMetrics {
  turnDetectionMs?: number;
  sttMs?: number;
  sttSpeculativeHit?: boolean;
  llmFirstTokenMs?: number;
  llmTotalMs?: number;
  ttsFirstByteMs?: number;
  /** User speech end (VAD) → first output audio byte sent. */
  e2eMs?: number;
  totalMs?: number;
}

export type RealtimeTurnKind = 'user' | 'first_message' | 'text';
export type RealtimeTurnStatus = 'completed' | 'cancelled' | 'failed' | 'blocked';
export type RealtimeTurnEndReason = 'semantic' | 'silence' | 'max_silence' | 'max_duration' | 'manual';

/** One conversational turn (user input → assistant response) as the engine reports it. */
export interface RealtimeTurnRecord {
  turnId: string;
  /** 0-based position within the session. */
  index: number;
  startedAt: Date;
  kind: RealtimeTurnKind;
  userText?: string;
  assistantText?: string;
  status: RealtimeTurnStatus;
  interrupted?: boolean;
  playedMs?: number;
  turnEndReason?: RealtimeTurnEndReason;
  endpointProbability?: number;
  metrics: RealtimeTurnMetrics;
  toolCalls?: Array<{ name: string; status: 'success' | 'error'; durationMs?: number }>;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  error?: string;
}

/** Stored turn (`realtime_session_turns`), deleted together with its session. */
export interface IRealtimeSessionTurn extends RealtimeTurnRecord {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  sessionId: string;
  createdAt?: Date;
}

/** One realtime connection, recorded for the observability dashboard. */
export interface IRealtimeSessionLog extends IUsageAttributionFields {
  _id?: ObjectId | string;
  tenantId: string;
  projectId?: string;
  /** RealtimeSession id (rt_*). */
  sessionId: string;
  realtimeModelKey?: string;
  chatModelKey?: string;
  transport: RealtimeSessionTransport;
  status: RealtimeSessionLogStatus;
  responseCount: number;
  inputAudioSeconds: number;
  usageInputTokens: number;
  usageOutputTokens: number;
  usageTotalTokens: number;
  /** Time from response.create to the first streamed delta (last response). */
  firstTokenLatencyMs?: number;
  errorMessage?: string;
  clientInfo?: Record<string, unknown>;
  /** Telephony call info (Twilio bridge / outbound calls). */
  call?: RealtimeCallInfo;
  /** `{{var}}` template variables the session was started with. */
  variables?: Record<string, string>;
  /** Turns recorded so far (see `realtime_session_turns`). */
  turnCount: number;
  /** End-to-end latency aggregates over the session's turns (ms). */
  avgE2eMs?: number;
  p50E2eMs?: number;
  p95E2eMs?: number;
  /** Why the audio pipeline runs degraded (e.g. VAD model unavailable → energy VAD). */
  degraded?: string;
  /** Resolved agent version (undefined = draft / chat model). */
  agentVersion?: number;
  startedAt: Date;
  endedAt?: Date;
  durationMs?: number;
  createdAt?: Date;
  updatedAt?: Date;
}

/** Atomic counters applied to a session log as the conversation progresses. */
export interface RealtimeSessionLogDelta {
  responseCount?: number;
  inputAudioSeconds?: number;
  usageInputTokens?: number;
  usageOutputTokens?: number;
  usageTotalTokens?: number;
}

// ── IAM document store (tenant-scoped, lazily created) ───────────────────
// A deliberately tiny, generic key → JSON document store used by the policy
// engine (src/lib/iam): custom policies, the policy-version counter, the
// workspace settings and the project-levels activation instant. The
// collections/tables are created on first use (no migration, no index
// requirement) and behave identically on MongoDB and SQLite. It is NOT a general
// query surface: documents are addressed by id.

// `iam_identities` is kept by the SQLite provider only: one small document per account that is of kind `external` or holds an
// external identity, addressed by the user id (the users table has no column for either; MongoDB keeps both on the user).
// `retention_policies` rides the same store: one document per tenant (src/lib/retention/policy.ts).
export const IAM_COLLECTIONS = ['iam_policies', 'iam_meta', 'iam_delegations', 'iam_identities', 'retention_policies'] as const;
export type IamCollectionName = typeof IAM_COLLECTIONS[number];

// ── Retention primitives (src/lib/retention) ─────────────────────────────
// The retention engine deletes and redacts rows of any registered log
// collection through these few generic operations. Collection and field names
// always come from the code registry (src/lib/retention/targets.ts), never from
// a request; the SQLite provider still refuses anything that is not a plain
// identifier.

/** A value condition on one field (status guards: never delete a running job). */
export interface RetentionWhere {
  field: string;
  in?: Array<string | number | boolean>;
  /** A row whose field is missing or null is not in the list. */
  notIn?: Array<string | number | boolean>;
  /** A number at least this; a missing or null field never matches. */
  atLeast?: number;
  /** `true`: the field holds a value (not absent, null or ''); `false`: it does not. */
  present?: boolean;
}

/** One row read by `retentionSelectRows`: its id, and the named fields as stored (a JSON column as its text on SQL). */
export interface RetentionRow {
  id: string;
  values: Record<string, unknown>;
}

export interface RetentionFilter {
  /** The row's age field (Date or ISO string on MongoDB, ISO string on SQLite). */
  timeField: string;
  /** Rows strictly older than this. */
  before: Date;
  /** Rows at or after this (a redaction watermark: everything older is already done). */
  after?: Date;
  /** Project scoping; needs `projectField`. */
  projectField?: string;
  projectIn?: string[];
  projectNotIn?: string[];
  where?: RetentionWhere[];
}

/**
 * Where a run of redaction batches has got to. A provider whose batches walk the time field in order (SQLite,
 * Postgres) sets `after` to the time of the latest row a batch cleared. The engine starts the next batch there, so the
 * run does not read again, batch after batch, the rows it already cleared (they still match the time range). A
 * provider that leaves it unset gets the same filter again (MongoDB).
 */
export interface RetentionBatchCursor {
  after?: Date;
  /**
   * How many rows the batch picked, when some of them may have been left because another statement changed them so
   * they no longer match (Postgres). The engine reads "more to do" from this, not from the rows changed: a batch that
   * picked a full page may have more after it even when it changed fewer.
   */
  picked?: number;
}

/**
 * A content field to clear. `null` removes it ($unset / NULL); `empty` writes ''
 * for columns the SQLite schema declares NOT NULL.
 */
export interface RetentionRedactField {
  field: string;
  clearTo: 'null' | 'empty';
  /**
   * What survives of the field: the batch stores `derive(value)` in `keepAs.field` (when that is still empty)
   * before it clears the field, so the trace keeps its shape when the content goes. A provider whose table lacks
   * `keepAs.field` leaves this field alone.
   */
  keepAs?: { field: string; derive: RetentionKeepDerivation };
}

/** Content-free values a redaction keeps (../../shared/tracingSectionShells). */
export type RetentionKeepDerivation = 'sectionShells' | 'errorType' | 'findingShells';

export interface IIamDoc {
  id: string;
  /** JSON-serialisable payload (keys must not contain '.' or start with '$'). */
  data: Record<string, unknown>;
  updatedAt: Date;
}

// ── IAM directory queries (read-only, paged server-side) ──────────────────
// What the Authorization center needs to browse ~20K employees without loading
// them all: searchable, offset-paged listings of users, groups, API tokens and
// audit events. `hasMore` is computed by reading one row past the page. Rows are
// returned in the usual domain shapes, except that a user's `password` is blanked.

export interface IamPageRequest {
  /** 1..200. */
  limit: number;
  offset?: number;
}

export interface IamPage<T> {
  items: T[];
  hasMore: boolean;
}

/** What selects users, whether they are listed or only counted. */
export interface IamUserFilter {
  tenantId: string;
  /** Case-insensitive substring of name or email. */
  q?: string;
  roles?: string[];
  /** 'active' includes accounts that never had a status. */
  status?: 'active' | 'disabled';
  /** Restrict to these ids (at most 500). */
  ids?: string[];
  /** Leave these ids out (at most 500). */
  excludeIds?: string[];
  /** true = accounts that cannot sign in (service accounts), false = accounts that can. A row without the flag can sign in. */
  canLogin?: boolean;
  /**
   * true = only `external` accounts (people of a host application, see `IUser.kind`), false = leave them out (the
   * workspace's own people). Absent = both.
   */
  external?: boolean;
  /** Where the account signs in. 'local' also matches rows that have no provider. */
  authProviders?: Array<'local' | 'ldap' | 'oidc' | 'saml'>;
  /**
   * true = only accounts with an unanswered invitation (they can sign in, someone invited them, they have not
   * accepted, and they are not disabled); false = leave those out.
   */
  invited?: boolean;
  /** Members of this group. */
  groupId?: string;
  /** Members of any of these groups (at most 500). An empty list matches nothing. */
  groupIds?: string[];
  /**
   * Members of this project: a direct membership, an entry of the legacy project list, or a group assigned to
   * the project. (Owners and admins are in every project; they match only when they are listed explicitly.)
   */
  projectId?: string;
  /** true = only accounts that asked for access (`IUser.accessRequest` is set), false = leave those out. */
  accessRequested?: boolean;
  /**
   * Only accounts whose last sign-in is before this moment: `lastSeenAt` (an external account's last sign-in through its
   * host application), else when the account was made.
   */
  lastSeenBefore?: Date;
  /** Only disabled accounts whose `disabledAt` is before this moment. */
  disabledBefore?: Date;
  /**
   * true = only accounts whose profile the retention rule already removed (no email, the name `Removed person`), false =
   * leave those out.
   */
  profileRemoved?: boolean;
}

/**
 * What an account must still be for `updateUser(id, data, guard)` to write. The check and the write are ONE atomic step on
 * every provider (a conditional update on MongoDB; the provider's own exclusive write section on SQLite and PostgreSQL), so
 * a decision made from an earlier read cannot overwrite what another writer did in between. Every field present must hold.
 */
export interface UserWriteGuard {
  /** 'active' includes an account that never had a status. */
  status?: 'active' | 'disabled';
  /** Who disabled the account (null = nobody). */
  disabledBy?: string | null;
  /** When it was disabled (null = never): together with `disabledBy` the generation of one disable. */
  disabledAt?: Date | null;
  /** 'member' includes an account with no kind. */
  kind?: 'member' | 'external';
  /** Its last sign-in (`lastSeenAt`, else `createdAt`) is before this moment. */
  lastSeenBefore?: Date;
  /** Its role is exactly this one (a write decided from a role it read, or a take-back of a role it gave). */
  role?: string;
  /**
   * It was last written at exactly this moment (`updatedAt`, which every write of the account sets): a revision. Any write of
   * the account since then fails the guard, so what one write did can be taken back without undoing anything decided after it.
   */
  updatedAt?: Date;
}

export interface IamUserQuery extends IamUserFilter, IamPageRequest {
  /** Default 'name'. Plain binary order on both backends (email by its lower-case form), the id breaks ties. */
  sort?: 'name' | 'email' | 'createdAt';
  dir?: 'asc' | 'desc';
}

export interface IamGroupFilter {
  tenantId: string;
  q?: string;
  ids?: string[];
  /** Where the group comes from; 'local' also matches rows that have no source. */
  sources?: Array<'local' | 'ldap' | 'oidc'>;
  /** Groups assigned to this project. */
  projectId?: string;
}

export interface IamGroupQuery extends IamGroupFilter, IamPageRequest {}

export interface IamTokenFilter {
  tenantId: string;
  /** Case-insensitive substring of the label or the visible prefix. */
  q?: string;
  userId?: string;
  projectId?: string;
  ids?: string[];
  /** 'expired' = has an expiry that has passed; 'active' = everything else. */
  status?: 'active' | 'expired';
  /** true = the token has a scope of its own (even an empty one), false = it inherits its owner's permissions. */
  scoped?: boolean;
  /** Only tokens of these owners (at most 500). An empty list matches nothing. */
  userIds?: string[];
  /** Leave out the tokens of these owners (at most 500). */
  excludeUserIds?: string[];
  /** The moment `status` is judged at (default: now). */
  now?: Date;
}

export interface IamTokenQuery extends IamTokenFilter, IamPageRequest {}

export interface IamAuditQuery extends IamPageRequest {
  tenantId: string;
  from?: Date;
  to?: Date;
  service?: string;
  outcome?: 'success' | 'failure' | 'denied';
  actorUserId?: string;
  /** actorUserId IN (...) - at most 5000 (a group's members). */
  actorUserIds?: string[];
  apiTokenId?: string;
  /** resourceType IN (...) */
  resourceTypes?: string[];
  /**
   * Also match rows with one of these events, whatever `service` / `resourceTypes`
   * say: the filter becomes (service AND resourceType IN ...) OR event IN (...).
   * Every other filter (tenant, dates, outcome, actor) still applies to both sides.
   */
  alsoEvents?: string[];
  /** MongoDB only: stop the server-side scan after this many milliseconds (SQLite ignores it). */
  maxTimeMs?: number;
  /** Exact match on one top-level metadata key (`key` is [A-Za-z_][A-Za-z0-9_]*). */
  metadata?: { key: string; value: string | number | boolean };
}
