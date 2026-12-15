import type {
  IMcpAuthConfig,
  IMcpExposureConfig,
  IMcpGuardrailConfig,
  IMcpRemoteConfig,
  IMcpStdioConfig,
  IMcpTool,
  IMcpToolAnnotations,
  McpAuthType,
  McpSourceType,
  IResourceAccessList,
  IMcpServerOwner,
} from '@/lib/database';
import type { SpecFormatHint } from '@/lib/services/specImport';
import type { IMcpCompositeMemberSummary } from './composite';
import type { McpRateLimits } from './rateLimitRules';

/**
 * What a create or update may send for `exposure`. A field left out keeps the stored value (update) or takes the
 * default (create): both protocols, the API-token access mode, header authentication off. `headerAuth: null` clears
 * the setting; a name may be left out when switching off or re-enabling a remembered one.
 */
export interface McpExposureInput {
  protocols?: IMcpExposureConfig['protocols'];
  accessMode?: IMcpExposureConfig['accessMode'];
  headerAuth?: { enabled: boolean; headerName?: string } | null;
}

// ── View types ──────────────────────────────────────────────────────────

export interface McpServerView {
  id: string;
  tenantId: string;
  projectId?: string;
  key: string;
  name: string;
  description?: string;
  sourceType: McpSourceType;
  tools: IMcpTool[];
  /** Tool names hidden from callers (tools/list, agents, execute). */
  disabledTools: string[];
  /** The stored `trustServerHints` setting (absent: the server was created before the setting existed). */
  trustServerHints?: boolean;
  /** Effective trust in the server's own hints (`serverHintsTrusted`): what agents and `tools/list` act on. */
  hintsTrusted: boolean;
  /** Operator overrides for the hints advertised in `tools/list`, keyed by tool name. */
  toolAnnotations?: Record<string, IMcpToolAnnotations>;
  /** Operator-authored tool descriptions, keyed by tool name. */
  toolDescriptions?: Record<string, string>;
  /** Operator-set exposed names, keyed by the real (discovered) tool name. */
  toolNames?: Record<string, string>;
  /** Operator-authored MCP `instructions`; served instead of `discoveredInstructions` when set. */
  instructions?: string;
  /** Rate limits on the server's tool calls (absent when none are set). */
  rateLimits?: McpRateLimits;
  /** Whether the limits count across all nodes (`cluster`, RATE_LIMIT_PROVIDER=redis) or on each node alone. */
  rateLimitCounting: 'cluster' | 'node';
  /**
   * The instructions the source supplied at its last discovery (upstream, provider or composite members). For a server
   * whose tools come from outside Console this is the APPROVED text: what the upstream sent since waits in
   * `instructionsReview` and is not served.
   */
  discoveredInstructions?: string;
  /** Instructions an upstream sent that wait for an operator's approval (absent: none). */
  instructionsReview?: McpInstructionsReviewView;
  /** sourceType 'composite' only: cached display summary of each member. */
  members?: IMcpCompositeMemberSummary[];
  toolsDiscoveredAt?: Date;
  upstreamBaseUrl?: string;
  /** Secrets are masked in views. */
  upstreamAuth: IMcpAuthConfig;
  remoteConfig?: IMcpRemoteConfig;
  /** Env values are masked in views. */
  stdioConfig?: IMcpStdioConfig;
  exposure: IMcpExposureConfig;
  /** Who may use the server's tools in an agent run (always present: a record without a list reads as `all`). */
  access: IResourceAccessList;
  /**
   * The agent the server belongs to, when it was created inside that agent (`IAgentResourceOwner`), or the person
   * who added it in a portal (`IPersonResourceOwner`).
   */
  owner?: IMcpServerOwner;
  /** Guardrail binding evaluated at `tool.pre` / `tool.post`. */
  guardrail?: IMcpGuardrailConfig;
  status: string;
  endpointSlug: string;
  totalRequests?: number;
  lastError?: { message: string; at: Date } | null;
  metadata?: Record<string, unknown>;
  createdBy: string;
  updatedBy?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * The instructions text waiting for review, as a view shows it. The text itself, and the excerpts of the findings
 * (parts of it), are present only for a caller who may edit the server (`locators: 'full'`).
 */
export interface McpInstructionsReviewView {
  reason: 'new' | 'changed' | 'scan';
  /** What a decision names (`toolReview.instructions.hash`). */
  hash: string;
  detectedAt: string;
  /** Length of the pending text. */
  chars: number;
  findings: Array<{ rule: string; severity: 'high' | 'medium' | 'low'; field: string; excerpt?: string }>;
  /** The pending text (writers only). */
  text?: string;
}

export interface McpRequestLogView {
  id: string;
  serverKey: string;
  toolName: string;
  status: string;
  latencyMs?: number;
  errorMessage?: string;
  requestPayload?: Record<string, unknown>;
  responsePayload?: Record<string, unknown>;
  callerTokenId?: string;
  callerType?: string;
  transport?: string;
  createdAt?: Date;
}

// ── Input types ─────────────────────────────────────────────────────────

export interface CreateMcpServerInput {
  name: string;
  /** Custom identifier for the token-authed API path (default: slugified from `name`). */
  key?: string;
  description?: string;
  /** MCP `instructions` served in `initialize` (default: whatever the source supplies). */
  instructions?: string;
  /** Tool source (default 'openapi' for backward compatibility). */
  sourceType?: McpSourceType;
  /** OpenAPI JSON/YAML or a Postman collection (sourceType 'openapi'). */
  openApiSpec?: string;
  /** How to interpret `openApiSpec` (default: auto-detect). */
  specFormat?: SpecFormatHint;
  upstreamBaseUrl?: string;
  upstreamAuth: {
    type: McpAuthType;
    token?: string;
    headerName?: string;
    headerValue?: string;
    username?: string;
    password?: string;
  };
  /** Remote MCP upstream (sourceType 'remote'). */
  remoteConfig?: IMcpRemoteConfig;
  /** Stdio launch config (sourceType 'stdio'). */
  stdioConfig?: IMcpStdioConfig;
  /** Console-native capability config (sourceType 'internal'). */
  internalConfig?: InternalMcpConfigInput;
  /** Member MCP servers to republish (sourceType 'composite'). */
  compositeConfig?: CompositeConfigInput;
  exposure?: McpExposureInput;
  /** Custom public-URL path segment (default: a random unguessable slug). Only
   *  meaningful once exposure.accessMode is 'public'; must be unique tenant-wide. */
  endpointSlug?: string;
  /** The guardrail that evaluates this server's tool calls; its own mode applies (omit = unguarded). */
  guardrail?: IMcpGuardrailConfig;
  /** Who may use the server's tools in an agent run (omit = everyone who can run the agent). */
  access?: IResourceAccessList;
  /**
   * The agent the new server belongs to (`IAgentResourceOwner`), or the person adding it in a portal
   * (`IPersonResourceOwner`). Set by the route once it has checked the agent / the person; fixed for the server's life
   * (an update never changes it).
   */
  owner?: IMcpServerOwner;
}

/** Which internal capability backs the server, and its instance + settings. */
export interface InternalMcpConfigInput {
  /** Provider id from the internal MCP provider registry, e.g. 'knowledge-base'. */
  provider: string;
  /** The provider-specific instance key, e.g. a RAG module key. */
  instanceKey: string;
  /** Provider-defined settings. Empty for 'knowledge-base' today. */
  config?: Record<string, unknown>;
}

/** The member servers a composite republishes, and how their tools are named. */
export interface CompositeConfigInput {
  members: Array<{
    /** Member MCP server's _id. */
    serverId: string;
    /** Exposed-name prefix for this member's tools; defaults to slug(serverKey). */
    toolPrefix?: string;
    /** Always prefix this member's tools, even when the name wouldn't collide. */
    alwaysPrefix?: boolean;
  }>;
}

export interface UpdateMcpServerInput {
  /** Rename the server's identifier (slugified + de-duplicated; empty/whitespace is ignored). */
  key?: string;
  name?: string;
  description?: string;
  openApiSpec?: string;
  specFormat?: SpecFormatHint;
  upstreamBaseUrl?: string;
  upstreamAuth?: IMcpAuthConfig;
  remoteConfig?: IMcpRemoteConfig;
  stdioConfig?: IMcpStdioConfig;
  /** Console-native capability config (sourceType 'internal'). */
  internalConfig?: InternalMcpConfigInput;
  /** Full replacement member list (sourceType 'composite'). */
  compositeConfig?: CompositeConfigInput;
  exposure?: McpExposureInput;
  /** Rename the server's public-URL path segment; must be unique tenant-wide. */
  endpointSlug?: string;
  /** The guardrail that evaluates this server's tool calls; its own mode applies (`{ mode: 'off' }` clears it). */
  guardrail?: IMcpGuardrailConfig;
  /** Full replacement of who may use the server's tools in an agent run. */
  access?: IResourceAccessList;
  status?: string;
  /** Opt-in policy for caller-supplied runtime header passthrough (null clears). */
  runtimeHeaders?: { allow?: boolean; allowedNames?: string[] } | null;
  /** Full replacement list of disabled tool names (empty array enables all). */
  disabledTools?: string[];
  /** Partial patch of per-tool annotation overrides (null/empty clears one). */
  toolAnnotations?: Record<string, IMcpToolAnnotations | null>;
  /** Partial patch of per-tool description overrides (null/empty restores the discovered text). */
  toolDescriptions?: Record<string, string | null>;
  /** Partial patch of per-tool name overrides, keyed by real tool name (null/empty restores the discovered name). */
  toolNames?: Record<string, string | null>;
  /** Full replacement of the server's rate limits (null removes them). Not for a composite server. */
  rateLimits?: McpRateLimits | null;
  /** PII policy whose round trip protects this server's tool calls (null turns it off). */
  piiProtection?: { policyKey: string } | null;
  /**
   * Trust the server's own read-only hints (remote and stdio servers). Turning it on needs MCP admin (the route
   * checks); turning it off needs write.
   */
  trustServerHints?: boolean;
  /** Full replacement list of tools that receive real values instead of PII tokens. */
  piiPassthroughTools?: string[];
  /** What an upstream change to a tool definition does: wait for approval, or only notify. */
  toolChangePolicy?: 'approve' | 'notify';
  /**
   * The guardrail that checks this server's tool definitions (null turns it off). Saving it,
   * even unchanged, checks every tool definition again.
   */
  definitionGuardrail?: { guardrailKey: string } | null;
  /**
   * Approve or reject tool definitions waiting for review (real tool names). An entry with `hash` holds only for the
   * definition with that hash (the `hash` of its review entry).
   */
  toolReview?: {
    approve?: Array<string | { name: string; hash: string }>;
    reject?: Array<string | { name: string; hash: string }>;
    /**
     * Approve or reject the `instructions` an upstream sent that wait for review. Always bound to the hash of the text
     * the reviewer saw (`instructionsReview.hash`): a text that changed since keeps waiting and the decision is refused.
     * Rejecting keeps the approved text and does not raise the rejected one again.
     */
    instructions?: { decision: 'approve' | 'reject'; hash: string };
  };
  /** Operator-authored MCP `instructions` (null/empty falls back to what the source supplies). */
  instructions?: string | null;
}

/** Request-scoped context threaded into audit writes. */
export interface McpAuditContext {
  performedBy: string;
  ipAddress?: string;
  userAgent?: string;
}

// ── OpenAPI parsing types ───────────────────────────────────────────────

export interface OpenApiSpec {
  openapi?: string;
  swagger?: string;
  info?: {
    title?: string;
    description?: string;
    version?: string;
  };
  servers?: Array<{ url: string; description?: string }>;
  paths?: Record<string, Record<string, OpenApiOperation>>;
}

export interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  description?: string;
  parameters?: Array<{
    name: string;
    in: string;
    required?: boolean;
    description?: string;
    schema?: Record<string, unknown>;
  }>;
  requestBody?: {
    required?: boolean;
    content?: Record<string, {
      schema?: Record<string, unknown>;
    }>;
  };
  responses?: Record<string, unknown>;
}
