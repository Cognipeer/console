import { isQuotaExceededError } from '@/lib/quota/serviceQuota';
import { ownedListFilterOf, readAgentIdInput, resolveOwningAgent } from '@/lib/services/agents/agentOwnedResources';
import { parseAccessListInput } from '@/lib/iam/accessList';
import type {
  IMcpAuthConfig,
  IMcpServer,
  McpAuthType,
  McpRequestLogFilter,
} from '@/lib/database';
import { runWithTenantScope } from '@/lib/database';
import type { McpCallerType } from '@/lib/database/provider/types.extended';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { SpecFormatHint } from '@/lib/services/specImport';
import { createLogger } from '@/lib/core/logger';
import { getConfig } from '@/lib/core/config';
import { consoleIdentityCallerOf, consoleIdentityIssuerInfo } from '@/lib/iam/consoleIdentity';
import {
  aggregateMcpRequestLogs,
  countMcpRequestLogs,
  createMcpServer,
  deleteMcpServer,
  executeMcpTool,
  getMcpMonitorSnapshot,
  getMcpServer,
  getMcpServerByKey,
  isMcpLogOutcome,
  isMcpOAuthRequiredError,
  isMcpOAuthRequiredMessage,
  resolveMcpLogCallers,
  isMcpServerChangedError,
  isMcpServerConfigError,
  MCP_OAUTH_REQUIRED_CODE,
  mcpInstructionsInputError,
  mcpRateLimitRetryAfter,
  listMcpAuditLogs,
  listMcpRequestLogs,
  listMcpServers,
  logMcpRequest,
  mcpRequestSecretValues,
  reachesTokenOnlyServer,
  refreshMcpServerTools,
  resolveExposure,
  resolveSourceType,
  serializeMcpServer,
  serializeMcpServerFull,
  stdioRuntimeAvailable,
  isStdioRunnerEnabled,
  updateMcpServer,
} from '@/lib/services/mcp';
import type {
  InternalMcpConfigInput,
  CompositeConfigInput,
  UpdateMcpServerInput,
} from '@/lib/services/mcp';
import { sanitizeCompositePrefix } from '@/lib/services/mcp';
import { oauthRedirectUri } from '@/lib/services/oauth';
import { INTERNAL_MCP_PROVIDERS } from '@/lib/services/mcp/internal/registry';
import { isMcpCapabilityForbiddenError } from '@/lib/services/mcp/capabilityGate';
import { guardrailStatusOf } from '@/lib/services/mcp/monitor';
import { logMcpAuditDurable } from '@/lib/services/mcp/requestLog';
import { isMcpMemberAccessDenial, isMcpMemberAccessError } from '@/lib/services/mcp/serverAccess';
import { authz } from '@/lib/iam/routeAuthz';
import { resolveHeaderAuth } from '@/lib/services/mcp/headerAuth';
import {
  getHeaderSecretStatus,
  headerSecretStatusForReader,
  isHeaderSecretError,
  revokeHeaderSecret,
  setHeaderSecret,
  type HeaderSecretInput,
  type HeaderSecretTarget,
} from '@/lib/services/mcp/headerSecret';
import {
  headerSecretProblemCode,
  headerSecretProblemKind,
  headerSecretProblemMessage,
  isValidHeaderSecretGrace,
} from '@/lib/services/mcp/headerSecretPolicy';
import {
  buildRuntimeContextFromRequest,
  describeRuntimeAuth,
  resolveRuntimeHeaders,
  runtimeHeaderPolicyFromMetadata,
} from '@/lib/services/runtimeContext';
import { mcpSandboxRunner, IS_ENTERPRISE_BUILD } from '@/enterprise/registry';
import { ensureMcpGuardrailHook } from '@/lib/services/guardrail/hooks/mcpHook';
import { isTenantModuleLicensed } from '@/lib/license/tenantLicense';
import { notInInstallationMessage, packageUpgradeMessage, PERSISTENT_SANDBOX } from '@/lib/license/packageMessages';
import {
  type ApiSessionContext,
  getClientIp,
  readJsonBody,
  requireProjectContextForRequest,
  sendProjectContextError,
  serviceActionAllowedForRequest,
  withApiRequestContext,
} from '../fastify-utils';
import {
  isMcpStoredSecretsMoveForbiddenError,
  mcpStoredSecretsMoveForbiddenBody,
} from '@/lib/services/mcp/storedSecretsGuard';
import { createMcpLogServerLoader, withoutPersonalMcpLogBodies, type McpLogServerLoader } from '../mcpLogVisibility';
import { withoutRestrictedMcpLogContent } from '../restrictedKnowledgeRequest';
import { mcpMemberAccessBody, sessionMayUseServer, sessionMemberUseCheck } from '../utils/mcpServerAccess';
import { dateOf, parseDateQueryRange } from '@/lib/utils/dateQueryParam';
import { queryLimit } from '../utils/pagingQuery';
import {
  PUBLIC_EXPOSURE_FORBIDDEN_ERROR,
  INVALID_AUTH_TYPE_ERROR,
  VALID_AUTH_TYPES,
  auditContextFor,
  connectorSecretAdminRequiredBody,
  connectorSecretRevivedBy,
  mcpCapabilityForbiddenBody,
  mcpLaunchCapabilities,
  maskedLocatorBody,
  maskedLocatorFieldOf,
  parseExposure,
  parseGuardrail,
  parseRemoteConfig,
  parseStdioConfig,
  publishesPublicly,
  readMcpCommonCreateFields,
  readMcpCreateHead,
  readMcpSecurityUpdate,
  TOOL_ANNOTATIONS_ADMIN_REQUIRED_BODY,
  toolAnnotationPatchLowersCaution,
  TRUST_SERVER_HINTS_FORBIDDEN_ERROR,
  readMcpUpstreamBody,
  requestHasMcpAdmin,
  requestHasMcpWrite,
  reviewAdminRefusalFor,
} from './mcp-shared';

const logger = createLogger('api:mcp');
const MCP_CALLER_TYPES: readonly McpCallerType[] = ['dashboard', 'api', 'agent', 'public', 'connector'];
const VALID_SOURCE_TYPES = ['openapi', 'remote', 'stdio', 'internal', 'composite'] as const;

/**
 * Resolve a server by id within the caller's project scope.
 *
 * findMcpServerById is scoped only by tenant DB, so without this an ordinary
 * member could address any project's server in the same tenant — reading its
 * config, flipping its exposure to public, or running its tools with the
 * upstream credentials it stores. Returns null for an out-of-scope id so it is
 * indistinguishable from a missing one. Owners/admins too (the active
 * project decides; they switch to reach another), and servers stored without a
 * projectId stay tenant-wide as findMcpServerByKey already treats them.
 * A server a person added in a portal for their own agents is managed there
 * only: it does not exist for these routes.
 */
async function serverInProjectScope(
  tenantDbName: string,
  id: string,
  projectId: string,
): Promise<IMcpServer | null> {
  const server = await getMcpServer(tenantDbName, id);
  if (!server || server.owner?.kind === 'person') return null;
  if (!server.projectId) return server;
  return String(server.projectId) === String(projectId) ? server : null;
}

/** What the header secret store and its audit rows need to address a server. */
function headerSecretTargetOf(server: IMcpServer, session: ApiSessionContext): HeaderSecretTarget {
  return {
    tenantId: String(server.tenantId),
    serverId: String(server._id),
    tenantDbName: session.tenantDbName,
    serverKey: server.key,
    ...(server.projectId ? { projectId: String(server.projectId) } : {}),
  };
}

/**
 * Reads the server a request log row belongs to (by id, else by key), or a composite's member by id: the servers the
 * route already holds are answered from memory, every other one is read once per request.
 */
function logServerLoader(tenantDbName: string, projectId: string, known: IMcpServer[] = []): McpLogServerLoader {
  return createMcpLogServerLoader(
    {
      byId: (serverId) => getMcpServer(tenantDbName, serverId),
      byKey: (serverKey) => getMcpServerByKey(tenantDbName, serverKey, projectId),
    },
    known,
  );
}

/**
 * Request log rows as the viewer may read them: the arguments, result and error text of another person's call on a
 * server that fetches with each person's own connection are withheld unless the viewer holds MCP admin
 * (`mcpLogVisibility.ts`), and so is the content of a call that handed on knowledge the viewer may not read.
 */
async function logRowsForViewer<T extends {
  requestPayload?: Record<string, unknown>;
  responsePayload?: Record<string, unknown>;
  errorMessage?: string;
  callerUserId?: string;
  serverId?: string;
  serverKey?: string;
  userId?: string;
}>(
  request: FastifyRequest,
  session: ApiSessionContext,
  projectId: string,
  rows: T[],
  known: IMcpServer[] = [],
) {
  const visible = await withoutPersonalMcpLogBodies(
    request,
    { viewerUserId: session.userId, projectId },
    rows,
    logServerLoader(session.tenantDbName, projectId, known),
  );
  return withoutRestrictedMcpLogContent(request, { tenantDbName: session.tenantDbName, viewerUserId: session.userId }, visible);
}

/**
 * 400 `invalid_header_secret` (with `field`), 400 `header_secret_is_api_token` (with `field`), 400 `weak_header_secret`
 * (with the `warnings` codes of a typed value that was not confirmed) and 409 `header_secret_changed` of the store; null
 * for any other error.
 */
function sendHeaderSecretError(reply: FastifyReply, error: unknown): ReturnType<FastifyReply['send']> | null {
  if (!isHeaderSecretError(error)) return null;
  if (error.code === 'header_secret_changed') return reply.code(409).send({ error: error.message, code: error.code });
  if (error.code === 'weak_header_secret') {
    return reply.code(400).send({ error: error.message, code: error.code, warnings: error.warnings ?? [] });
  }
  return reply.code(400).send({ error: error.message, code: error.code, ...(error.field ? { field: error.field } : {}) });
}

/** The body of a header secret request, checked before the server's state is: the answer is `null` (400 sent) or the input. */
function readHeaderSecretBody(
  request: FastifyRequest,
  reply: FastifyReply,
): { input: HeaderSecretInput; graceSeconds: number; acceptWeak: boolean } | null {
  const fail = (
    field: 'mode' | 'value' | 'graceSeconds' | 'acceptWeak',
    error: string,
    code: 'invalid_header_secret' | 'header_secret_is_api_token' = 'invalid_header_secret',
  ) => {
    void reply.code(400).send({ error, code, field });
    return null;
  };
  let body: unknown;
  try {
    body = readJsonBody<unknown>(request);
  } catch {
    return fail('mode', 'A JSON body is required');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return fail('mode', 'A JSON object is required');
  const { mode, value, graceSeconds, acceptWeak } = body as {
    mode?: unknown;
    value?: unknown;
    graceSeconds?: unknown;
    acceptWeak?: unknown;
  };
  if (graceSeconds !== undefined && !isValidHeaderSecretGrace(graceSeconds)) {
    return fail('graceSeconds', 'graceSeconds must be a whole number of seconds from 0 to 86400');
  }
  // A confirmation is a real boolean: a string or a number is a mistake, never a "yes".
  if (acceptWeak !== undefined && typeof acceptWeak !== 'boolean') {
    return fail('acceptWeak', 'acceptWeak must be true or false');
  }
  const grace = graceSeconds === undefined ? 0 : (graceSeconds as number);
  const accepted = acceptWeak === true;
  if (mode === 'generate') return { input: { mode: 'generate' }, graceSeconds: grace, acceptWeak: accepted };
  if (mode === 'custom') {
    const kind = headerSecretProblemKind(value);
    if (kind) return fail('value', headerSecretProblemMessage(kind), headerSecretProblemCode(kind));
    return { input: { mode: 'custom', value: value as string }, graceSeconds: grace, acceptWeak: accepted };
  }
  return fail('mode', 'mode must be "generate" or "custom"');
}

/** Maps `resolveEndpointSlug`'s thrown errors to proper status codes; null if `error` isn't one of them. */
function sendEndpointSlugError(reply: FastifyReply, error: unknown): ReturnType<FastifyReply['send']> | null {
  if (!(error instanceof Error)) return null;
  if (error.message.startsWith('Custom path must be')) {
    return reply.code(400).send({ error: error.message });
  }
  if (error.message.includes('is already used by another MCP server')) {
    return reply.code(409).send({ error: error.message });
  }
  return null;
}

/** The 402 text of a stdio server set to run in a sandbox when the build or the license package has no sandbox. */
function sandboxExecutionUnavailableMessage(): string {
  return mcpSandboxRunner.current
    ? packageUpgradeMessage(PERSISTENT_SANDBOX)
    : notInInstallationMessage(PERSISTENT_SANDBOX);
}

function parseInternalConfig(raw: unknown): InternalMcpConfigInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as { provider?: unknown; instanceKey?: unknown; config?: unknown };
  if (typeof value.provider !== 'string' || !value.provider.trim()) return undefined;
  if (typeof value.instanceKey !== 'string' || !value.instanceKey.trim()) return undefined;
  return {
    provider: value.provider.trim(),
    instanceKey: value.instanceKey.trim(),
    config: value.config && typeof value.config === 'object'
      ? value.config as Record<string, unknown>
      : undefined,
  };
}

/** Shape-only parse — deep validation (member exists, same tenant/project, no
 *  nesting) happens against the DB inside createMcpServer/updateMcpServer. */
function parseCompositeConfig(raw: unknown): CompositeConfigInput | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as { members?: unknown };
  if (!Array.isArray(value.members)) return undefined;
  const members: CompositeConfigInput['members'] = [];
  for (const m of value.members) {
    if (!m || typeof m !== 'object') continue;
    const entry = m as { serverId?: unknown; toolPrefix?: unknown; alwaysPrefix?: unknown };
    if (typeof entry.serverId !== 'string' || !entry.serverId.trim()) continue;
    members.push({
      serverId: entry.serverId.trim(),
      toolPrefix: sanitizeCompositePrefix(entry.toolPrefix),
      alwaysPrefix: entry.alwaysPrefix === true,
    });
  }
  return { members };
}

export const mcpApiPlugin: FastifyPluginAsync = async (app) => {
  app.get('/mcp', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const query = (request.query ?? {}) as {
        search?: string;
        status?: 'active' | 'disabled';
        agentId?: string;
        owned?: string;
      };
      // The hub by default; `agentId` adds that agent's own servers (`owned=only`: just those).
      const owned = ownedListFilterOf(query);
      if (!owned.ok) return reply.code(400).send({ error: owned.error });

      const servers = await listMcpServers(session.tenantDbName, {
        projectId,
        search: query.search,
        status: query.status,
        ...owned.filter,
      });

      // A reader sees each server's URL and launch arguments masked; whoever may edit them sees them as stored.
      const canEdit = await requestHasMcpWrite(request, projectId);
      return reply.code(200).send({
        servers: servers.map((server) => serializeMcpServer(server, { locators: canEdit ? 'full' : 'masked' })),
      });
    } catch (error) {
      logger.error('List MCP servers error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Internal error',
        });
    }
  }));

  // Runtime capabilities for the create screen: which source types /
  // execution modes are available on this deployment.
  app.get('/mcp/capabilities', withApiRequestContext(async (request, reply) => {
    try {
      const { session } = await requireProjectContextForRequest(request);
      const [npxAvailable, uvxAvailable, sandboxLicensed, hubLicensed] = await Promise.all([
        stdioRuntimeAvailable('npx'),
        stdioRuntimeAvailable('uvx'),
        isTenantModuleLicensed(session.tenantId, 'sandbox'),
        isTenantModuleLicensed(session.tenantId, 'mcp-hub'),
      ]);
      // Resolve rather than peek: the seam is filled lazily on first use (a
      // module-scope read of the ref crashes the enterprise build — see
      // `ensureMcpGuardrailHook`), so reading `mcpGuardrailHook.current`
      // directly would report the guardrail as unavailable on any process
      // that had not yet run an MCP tool call.
      const guardrailHookAvailable = Boolean(ensureMcpGuardrailHook());
      // Sandbox execution is a package-module sub-feature: a tenant may use it
      // only when the runtime seam is wired (enterprise build) AND the tenant's
      // license package includes `sandbox`. `available` therefore folds both;
      // `seamAvailable`/`licenseEnterprise` let the UI explain WHY it is
      // unavailable (build vs. package). `licenseEnterprise` is a wire name kept
      // for the UI: it means "the package includes the module".
      //
      // Guardrail enforcement is NOT one of those any more — it is community,
      // in every build and in every package, so its `licenseEnterprise` is
      // always true and nothing gates on it.
      return reply.code(200).send({
        stdioSubprocess: {
          enabled: isStdioRunnerEnabled(),
          npx: npxAvailable,
          uvx: uvxAvailable,
        },
        stdioSandbox: {
          available: Boolean(mcpSandboxRunner.current) && sandboxLicensed,
          seamAvailable: Boolean(mcpSandboxRunner.current),
          enterpriseBuild: IS_ENTERPRISE_BUILD,
          licenseEnterprise: sandboxLicensed,
        },
        // The canonical block. `available` is the single key the UI should read.
        guardrail: {
          available: guardrailHookAvailable,
          seamAvailable: guardrailHookAvailable,
          enterpriseBuild: IS_ENTERPRISE_BUILD,
          licenseEnterprise: true,
          requiresEnterprise: false,
        },
        // MCP Hubs ship as a whole separate plugin in the enterprise overlay
        // (no seam ref to check, unlike sandbox/guardrail) — the build flag
        // alone says whether the /api/mcp/hubs routes even exist.
        mcpHub: {
          available: IS_ENTERPRISE_BUILD && hubLicensed,
          enterpriseBuild: IS_ENTERPRISE_BUILD,
          licenseEnterprise: hubLicensed,
        },
        // What a server set up for Console identity verifies its tokens against.
        consoleIdentity: consoleIdentityIssuerInfo(session.tenantId),
        // OAuth 2.0 upstreams: the one redirect URI of every OAuth app (Settings → OAuth apps); whose connection a server
        // without a choice uses, and whether "the person's own, else the shared one" may be chosen (MCP_OAUTH_TENANT_FALLBACK).
        oauth: {
          redirectUri: oauthRedirectUri(),
          defaultConnectionMode: getConfig().mcp.oauth.defaultConnectionMode,
          tenantFallback: getConfig().mcp.oauth.tenantFallback,
        },
        // `available: false` (an enterprise module or license missing) hides the provider on the create screen;
        // `tokenOnly`: a server on it, and a composite that includes one, takes an API token only.
        internalProviders: await Promise.all(INTERNAL_MCP_PROVIDERS.map(async (p) => ({
          id: p.id,
          label: p.label,
          description: p.description,
          configFields: p.configFields,
          tokenOnly: p.tokenOnly === true,
          available: p.isAvailable ? await p.isAvailable({ tenantId: session.tenantId }).catch(() => false) : true,
        }))),
      });
    } catch (error) {
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: error instanceof Error ? error.message : 'Internal error' });
    }
  }));

  // Unified monitor snapshot: per-server runtime state + 24h aggregates +
  // recent request/audit activity.
  app.get('/mcp/monitor', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const snapshot = await getMcpMonitorSnapshot(session.tenantDbName, projectId);
      return reply.code(200).send({
        ...snapshot,
        recentLogs: await logRowsForViewer(request, session, projectId, snapshot.recentLogs),
      });
    } catch (error) {
      logger.error('MCP monitor snapshot error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: error instanceof Error ? error.message : 'Internal error' });
    }
  }));

  // Project-wide audit trail (optionally filtered by server/action).
  app.get('/mcp/audit', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const query = (request.query ?? {}) as {
        serverKey?: string;
        action?: string;
        limit?: string;
        skip?: string;
      };
      const logs = await listMcpAuditLogs(session.tenantDbName, {
        projectId,
        serverKey: query.serverKey,
        action: query.action,
        limit: queryLimit(query.limit, 50, 200),
        skip: Math.max(Number.parseInt(query.skip ?? '0', 10) || 0, 0),
      });
      return reply.code(200).send({ logs });
    } catch (error) {
      logger.error('List MCP audit logs error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: error instanceof Error ? error.message : 'Internal error' });
    }
  }));

  app.post('/mcp', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const body = readJsonBody<Record<string, unknown>>(request);

      const head = readMcpCreateHead(body, { allowedSourceTypes: VALID_SOURCE_TYPES });
      if (!head.ok) {
        return reply.code(head.status).send({ error: head.error });
      }
      const { sourceType, stdioConfig } = head.value;
      const maskedField = maskedLocatorFieldOf(body);
      if (maskedField) return reply.code(400).send(maskedLocatorBody(maskedField));

      const internalConfig = parseInternalConfig(body.internalConfig);
      if (sourceType === 'internal') {
        if (!internalConfig) {
          return reply.code(400).send({ error: 'internalConfig.provider and internalConfig.instanceKey are required' });
        }
        if (!INTERNAL_MCP_PROVIDERS.some((p) => p.id === internalConfig.provider)) {
          return reply.code(400).send({ error: `Unknown internal provider "${internalConfig.provider}"` });
        }
      }

      const compositeConfig = parseCompositeConfig(body.compositeConfig);
      if (sourceType === 'composite' && !compositeConfig?.members.length) {
        return reply.code(400).send({ error: 'compositeConfig.members must include at least one member server' });
      }

      // Package-module sub-feature: persistent sandbox execution needs the
      // runtime seam (enterprise build) AND `sandbox` in the license package.
      // Reject up-front with a clear 402 — it literally cannot run otherwise,
      // so a silent save would strand the tenant. (The guardrail binding needs
      // no gate at all: it is community and enforces in every package.)
      if (stdioConfig?.executionMode === 'sandbox'
        && !(mcpSandboxRunner.current && await isTenantModuleLicensed(session.tenantId, 'sandbox'))) {
        return reply.code(402).send({
          error: sandboxExecutionUnavailableMessage(),
          module: 'sandbox',
          requiresEnterprise: true,
        });
      }

      // Publishing at the public URL is admin-level, like a stdio subprocess.
      if (publishesPublicly(body) && !(await requestHasMcpAdmin(request, session))) {
        return reply.code(403).send({ error: PUBLIC_EXPOSURE_FORBIDDEN_ERROR });
      }

      const upstream = readMcpUpstreamBody(body, sourceType);
      if (!upstream.ok) {
        return reply.code(upstream.status).send({ error: upstream.error });
      }

      const access = body.access !== undefined ? parseAccessListInput(body.access) : undefined;
      if (access && !access.ok) return reply.code(400).send({ error: access.error });
      // Created inside an agent: the server belongs to that agent of this project, and to nothing else.
      const ownerInput = readAgentIdInput(body.ownerAgentId, 'ownerAgentId');
      if (!ownerInput.ok) return reply.code(400).send({ error: ownerInput.error });
      const owner = ownerInput.agentId ? await resolveOwningAgent(session.tenantDbName, projectId, ownerInput.agentId) : undefined;
      if (owner === null) return reply.code(400).send({ error: 'ownerAgentId must be an agent of this project' });

      const server = await createMcpServer(
        session.tenantDbName,
        session.tenantId,
        session.userId,
        projectId,
        {
          ...readMcpCommonCreateFields(body, head.value, upstream.upstreamAuth),
          sourceType,
          internalConfig,
          compositeConfig,
          endpointSlug: typeof body.endpointSlug === 'string' && body.endpointSlug.trim()
            ? body.endpointSlug.trim()
            : undefined,
          ...(access?.ok ? { access: access.access } : {}),
          ...(owner ? { owner } : {}),
        },
        auditContextFor(request, session.userId),
        {
          capabilities: mcpLaunchCapabilities(request, projectId, { session }),
          // A composite republishes its members' tools: the saver must be allowed to use each member.
          canUseCompositeMember: sessionMemberUseCheck(request, session),
          canUseWorkloadGrant: () => serviceActionAllowedForRequest(request, 'mcp', 'admin', { projectId }),
        },
      );

      // The caller just wrote these values, and the route's own gate asks for write: they are shown as stored.
      return reply.code(201).send({
        server: serializeMcpServer(server, { locators: 'full' }),
      });
    } catch (error) {
      if (isMcpCapabilityForbiddenError(error)) return reply.code(403).send(mcpCapabilityForbiddenBody(error));
      if (isMcpMemberAccessError(error)) return reply.code(403).send(mcpMemberAccessBody(error));
      if (isMcpStoredSecretsMoveForbiddenError(error)) return reply.code(403).send(mcpStoredSecretsMoveForbiddenBody(error));
      if (isMcpServerConfigError(error)) return reply.code(400).send({ error: error.message });
      logger.error('Create MCP server error', { error });
      return sendProjectContextError(reply, error)
        ?? sendEndpointSlugError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Internal error',
        });
    }
  }));

  app.get('/mcp/:id', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      const query = (request.query ?? {}) as {
        includeAggregate?: string;
        includeLogs?: string;
        includeAudit?: string;
        includeCapabilities?: string;
      };

      const server = await serverInProjectScope(session.tenantDbName, id, projectId);
      if (!server) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      // Whoever may edit the server sees what it stores; a reader sees its URL, launch arguments and OpenAPI server
      // addresses masked, and only part of the connector secret's status.
      const canEdit = await requestHasMcpWrite(request, projectId);
      const headerSecret = await runWithTenantScope(session.tenantDbName, (db) =>
        getHeaderSecretStatus(db, { tenantId: String(server.tenantId), serverId: String(server._id) }));

      const payload: Record<string, unknown> = {
        server: serializeMcpServerFull(server, { locators: canEdit ? 'full' : 'masked' }),
        // Whether the server has a connector secret, never the secret (set, where it came from, its last characters when it
        // was generated, when it was set and which generation; with write access also its length and who set it): read
        // on demand from a document of its own, not part of the server.
        headerSecret: canEdit ? headerSecret : headerSecretStatusForReader(headerSecret),
      };

      // What checks the server's calls, looked up the way the hook does (project first, then tenant-wide): the page cannot
      // work it out from the project's guardrail list, which does not hold the tenant-wide default result check. A failed
      // read leaves it out and the page falls back to its own reading.
      try {
        payload.guardrailStatus = await guardrailStatusOf(session.tenantDbName, server);
      } catch (error) {
        logger.warn('Could not look up the server\'s guardrail', { serverId: id, error });
      }

      // May the caller trust the server's own hints (MCP admin)? The Security tab disables the switch without it.
      if (query.includeCapabilities === 'true') {
        payload.canTrustServerHints = await requestHasMcpAdmin(request, session);
      }

      if (query.includeLogs === 'true') {
        payload.logs = await logRowsForViewer(
          request,
          session,
          projectId,
          await listMcpRequestLogs(session.tenantDbName, server, { limit: 50 }),
          [server],
        );
      }

      if (query.includeAggregate === 'true') {
        payload.aggregate = await aggregateMcpRequestLogs(session.tenantDbName, server, {
          groupBy: 'day',
        });
      }

      if (query.includeAudit === 'true') {
        // Keys are unique per project only: the trail is read for this server's own scope (its project, or the
        // project-less rows of a tenant-wide server).
        payload.audit = await listMcpAuditLogs(session.tenantDbName, {
          projectId: server.projectId ? String(server.projectId) : null,
          serverKey: server.key,
          limit: 50,
        });
      }

      return reply.code(200).send(payload);
    } catch (error) {
      logger.error('Get MCP server error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Internal error',
        });
    }
  }));

  app.patch('/mcp/:id', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      const existingServer = await serverInProjectScope(session.tenantDbName, id, projectId);
      if (!existingServer) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }
      const body = readJsonBody<Record<string, unknown>>(request);
      // What a reader was shown is never written back as the value.
      const maskedField = maskedLocatorFieldOf(body);
      if (maskedField) return reply.code(400).send(maskedLocatorBody(maskedField));

      const security = await readMcpSecurityUpdate(body, { tenantDbName: session.tenantDbName, projectId });
      if ('error' in security) return reply.code(400).send({ error: security.error });

      const authType = body.upstreamAuth && typeof body.upstreamAuth === 'object'
        ? (body.upstreamAuth as { type?: unknown }).type
        : undefined;
      if (authType !== undefined && !VALID_AUTH_TYPES.includes(authType as McpAuthType)) {
        return reply.code(400).send({ error: INVALID_AUTH_TYPE_ERROR });
      }

      if (body.status !== undefined && body.status !== 'active' && body.status !== 'disabled') {
        return reply.code(400).send({ error: 'status must be "active" or "disabled"' });
      }

      if (body.disabledTools !== undefined
        && (!Array.isArray(body.disabledTools) || body.disabledTools.some((n) => typeof n !== 'string'))) {
        return reply.code(400).send({ error: 'disabledTools must be an array of tool names' });
      }

      if (body.toolAnnotations !== undefined
        && (typeof body.toolAnnotations !== 'object' || body.toolAnnotations === null
          || Array.isArray(body.toolAnnotations))) {
        return reply.code(400).send({ error: 'toolAnnotations must be an object keyed by tool name' });
      }

      if (body.toolDescriptions !== undefined
        && (typeof body.toolDescriptions !== 'object' || body.toolDescriptions === null
          || Array.isArray(body.toolDescriptions))) {
        return reply.code(400).send({ error: 'toolDescriptions must be an object keyed by tool name' });
      }

      if (body.toolNames !== undefined
        && (typeof body.toolNames !== 'object' || body.toolNames === null
          || Array.isArray(body.toolNames))) {
        return reply.code(400).send({ error: 'toolNames must be an object keyed by tool name' });
      }

      if (body.compositeConfig !== undefined) {
        const parsed = parseCompositeConfig(body.compositeConfig);
        if (!parsed?.members.length) {
          return reply.code(400).send({ error: 'compositeConfig.members must include at least one member server' });
        }
      }

      const instructionsError = mcpInstructionsInputError(body.instructions);
      if (instructionsError) return reply.code(400).send({ error: instructionsError });

      // Package-module sub-feature gate (mirrors POST): a tenant whose package
      // leaves out `sandbox` may not turn on persistent sandbox execution via
      // edit. The guardrail binding is ungated, in every package, to match
      // create behaviour.
      const nextStdioConfig = body.stdioConfig !== undefined ? parseStdioConfig(body.stdioConfig) : undefined;
      const nextGuardrail = body.guardrail !== undefined ? parseGuardrail(body.guardrail) : undefined;
      if (nextStdioConfig?.executionMode === 'sandbox'
        && !(mcpSandboxRunner.current && await isTenantModuleLicensed(session.tenantId, 'sandbox'))) {
        return reply.code(402).send({
          error: sandboxExecutionUnavailableMessage(),
          module: 'sandbox',
          requiresEnterprise: true,
        });
      }

      if (publishesPublicly(body, existingServer) && !(await requestHasMcpAdmin(request, session))) {
        return reply.code(403).send({ error: PUBLIC_EXPOSURE_FORBIDDEN_ERROR });
      }
      // Trusting the server's own hints lets its tools skip approval: admin. Turning it off is a plain write.
      if (security.fields.trustServerHints === true && !(await requestHasMcpAdmin(request, session))) {
        return reply.code(403).send({ error: TRUST_SERVER_HINTS_FORBIDDEN_ERROR });
      }
      // A marking that asks for less caution lets a tool skip approval, as trusting the hints does: admin. Marking a tool
      // with more caution is a plain write.
      if (toolAnnotationPatchLowersCaution(existingServer, body.toolAnnotations, { trustServerHints: security.fields.trustServerHints })
        && !(await requestHasMcpAdmin(request, session))) {
        return reply.code(403).send({ ...TOOL_ANNOTATIONS_ADMIN_REQUIRED_BODY });
      }
      // An edit that makes header authentication effective while a connector secret is kept (switching it on, or leaving
      // public access with it on) revives that secret: admin. Off, or with no stored secret, is a plain write.
      const revived = await connectorSecretRevivedBy(body, existingServer, session.tenantDbName);
      if (revived && !(await requestHasMcpAdmin(request, session))) {
        return reply.code(403).send(connectorSecretAdminRequiredBody(revived));
      }
      // Two review decisions take away a safeguard, so they are admin's: switching the change policy to `notify`, and
      // approving a definition or instructions text the scan flagged (also in the same request as an edit that
      // re-discovers the tools). Rejecting and approving a new or changed one on its own stay a plain write.
      const reviewRefusal = reviewAdminRefusalFor(body, security.fields, existingServer);
      if (reviewRefusal && !(await requestHasMcpAdmin(request, session))) {
        return reply.code(403).send(reviewRefusal);
      }

      const nextInternalConfig = body.internalConfig !== undefined ? parseInternalConfig(body.internalConfig) : undefined;

      const nextAccess = body.access !== undefined ? parseAccessListInput(body.access) : undefined;
      if (nextAccess && !nextAccess.ok) return reply.code(400).send({ error: nextAccess.error });

      const updated = await updateMcpServer(session.tenantDbName, id, session.userId, {
        key: typeof body.key === 'string' && body.key.trim() ? body.key.trim() : undefined,
        description: body.description as string | undefined,
        name: body.name as string | undefined,
        openApiSpec: body.openApiSpec as string | undefined,
        specFormat: typeof body.specFormat === 'string' ? body.specFormat as SpecFormatHint : undefined,
        status: body.status as 'active' | 'disabled' | undefined,
        upstreamAuth: body.upstreamAuth as IMcpAuthConfig | undefined,
        upstreamBaseUrl: body.upstreamBaseUrl as string | undefined,
        remoteConfig: body.remoteConfig !== undefined ? parseRemoteConfig(body.remoteConfig) : undefined,
        stdioConfig: nextStdioConfig,
        internalConfig: nextInternalConfig,
        compositeConfig: body.compositeConfig !== undefined ? parseCompositeConfig(body.compositeConfig) : undefined,
        exposure: body.exposure !== undefined ? parseExposure(body.exposure) : undefined,
        endpointSlug: typeof body.endpointSlug === 'string' && body.endpointSlug.trim()
          ? body.endpointSlug.trim()
          : undefined,
        guardrail: nextGuardrail,
        ...(nextAccess?.ok ? { access: nextAccess.access } : {}),
        ...security.fields,
        disabledTools: body.disabledTools as string[] | undefined,
        toolAnnotations: body.toolAnnotations as UpdateMcpServerInput['toolAnnotations'],
        toolDescriptions: body.toolDescriptions as UpdateMcpServerInput['toolDescriptions'],
        toolNames: body.toolNames as UpdateMcpServerInput['toolNames'],
        instructions: body.instructions as string | null | undefined,
      }, auditContextFor(request, session.userId), {
        canMoveStoredSecrets: () => serviceActionAllowedForRequest(request, 'mcp', 'admin', { projectId }),
        capabilities: mcpLaunchCapabilities(request, projectId, { session }),
        // A new member list of a composite: the saver must be allowed to use each member.
        canUseCompositeMember: sessionMemberUseCheck(request, session),
        // The service is the second line behind the review gate above: it asks again, on the entry as it finds it, for a
        // decision that approves a flagged definition or text or that names what this request itself put there.
        canApproveFlagged: () => requestHasMcpAdmin(request, session),
        canUseWorkloadGrant: () => serviceActionAllowedForRequest(request, 'mcp', 'admin', { projectId }),
      });

      if (!updated) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      // The route's own gate asks for write: the values are shown as stored.
      return reply.code(200).send({ server: serializeMcpServerFull(updated, { locators: 'full' }) });
    } catch (error) {
      if (isMcpCapabilityForbiddenError(error)) return reply.code(403).send(mcpCapabilityForbiddenBody(error));
      if (isMcpMemberAccessError(error)) return reply.code(403).send(mcpMemberAccessBody(error));
      if (isMcpStoredSecretsMoveForbiddenError(error)) return reply.code(403).send(mcpStoredSecretsMoveForbiddenBody(error));
      if (isMcpServerChangedError(error)) return reply.code(409).send({ error: error.message, code: error.code });
      if (isMcpServerConfigError(error)) return reply.code(400).send({ error: error.message });
      logger.error('Update MCP server error', { error });
      return sendProjectContextError(reply, error)
        ?? sendEndpointSlugError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Internal error',
        });
    }
  }));

  app.delete('/mcp/:id', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      if (!(await serverInProjectScope(session.tenantDbName, id, projectId))) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }
      const deleted = await deleteMcpServer(
        session.tenantDbName,
        id,
        auditContextFor(request, session.userId),
      );

      if (!deleted) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Delete MCP server error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Internal error',
        });
    }
  }));

  // The connector secret of a server: a value of its own, for clients that cannot hold an API token, sent in the server's
  // header on its connector URL. Setting or replacing it creates a credential-bearing way in that the policy engine never
  // sees (like publishing a public URL), so it needs MCP admin; revoking only lowers exposure, so it needs write.
  app.post('/mcp/:id/header-secret', { config: authz.service('mcp', 'admin') }, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      const server = await serverInProjectScope(session.tenantDbName, id, projectId);
      // An agent's own server has no connector URL: it answers like a missing one.
      if (!server || server.owner) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }
      const body = readHeaderSecretBody(request, reply);
      if (!body) return reply;

      if (!resolveHeaderAuth(server.exposure)) {
        return reply.code(409).send({
          error: 'Switch on header authentication for this MCP server before setting a connector secret',
          code: 'header_auth_required',
        });
      }
      // A public server has its public URL; a browser or a sandbox is served with an API token only.
      if (resolveExposure(server).accessMode === 'public'
        || await runWithTenantScope(session.tenantDbName, (db) => reachesTokenOnlyServer(db, server))) {
        return reply.code(409).send({
          error: 'A connector secret is not available for a public server or for one that runs a browser or a sandbox',
          code: 'header_secret_unsupported',
        });
      }

      const result = await runWithTenantScope(session.tenantDbName, (db) => setHeaderSecret(
        db,
        headerSecretTargetOf(server, session),
        body.input,
        {
          setBy: session.userId,
          audit: auditContextFor(request, session.userId),
          graceSeconds: body.graceSeconds,
          acceptWeak: body.acceptWeak,
          warningContext: { serverKey: server.key, serverName: server.name, workspaceSlug: session.tenantSlug },
        },
      ));
      // A generated value is in this answer and nowhere else: nothing may keep a copy.
      reply.header('Cache-Control', 'no-store');
      return reply.code(result.replaced ? 200 : 201).send({
        headerSecret: result.status,
        ...(result.value !== undefined ? { value: result.value } : {}),
        ...(result.warnings.length ? { warnings: result.warnings } : {}),
      });
    } catch (error) {
      // The store's own refusals (a value it will not take, a replace that lost a race) are answers, not faults.
      const refused = sendHeaderSecretError(reply, error);
      if (refused) return refused;
      logger.error('Set MCP header secret error', { error: error instanceof Error ? error.message : String(error) });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: 'Internal error' });
    }
  }));

  app.delete('/mcp/:id/header-secret', { config: authz.service('mcp', 'write') }, withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      const server = await serverInProjectScope(session.tenantDbName, id, projectId);
      if (!server || server.owner) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }
      const { revoked } = await runWithTenantScope(session.tenantDbName, (db) => revokeHeaderSecret(
        db,
        headerSecretTargetOf(server, session),
        { reason: 'admin', performedBy: session.userId, audit: auditContextFor(request, session.userId) },
      ));
      return reply.code(200).send({ success: true, revoked });
    } catch (error) {
      logger.error('Revoke MCP header secret error', { error: error instanceof Error ? error.message : String(error) });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({ error: 'Internal error' });
    }
  }));

  // Re-run tool discovery against the remote/stdio source.
  app.post('/mcp/:id/refresh-tools', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      if (!(await serverInProjectScope(session.tenantDbName, id, projectId))) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }
      const updated = await refreshMcpServerTools(
        session.tenantDbName,
        id,
        session.userId,
        auditContextFor(request, session.userId),
      );
      if (!updated) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }
      // The route's own gate asks for write: the values are shown as stored.
      return reply.code(200).send({ server: serializeMcpServerFull(updated, { locators: 'full' }) });
    } catch (error) {
      if (isMcpServerChangedError(error)) return reply.code(409).send({ error: error.message, code: error.code });
      logger.error('Refresh MCP tools error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Tool discovery failed',
        });
    }
  }));

  app.get('/mcp/:id/logs', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      const server = await serverInProjectScope(session.tenantDbName, id, projectId);

      if (!server) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      const query = (request.query ?? {}) as {
        from?: string;
        keyword?: string;
        limit?: string;
        page?: string;
        skip?: string;
        status?: string;
        to?: string;
        toolName?: string;
        outcome?: string;
        callerType?: string;
        callerUserId?: string;
        callerTokenId?: string;
      };
      if (query.outcome && !isMcpLogOutcome(query.outcome)) {
        return reply.code(400).send({ error: 'Invalid outcome' });
      }
      if (query.callerType && !MCP_CALLER_TYPES.includes(query.callerType as McpCallerType)) {
        return reply.code(400).send({ error: 'Invalid callerType' });
      }
      const limit = queryLimit(query.limit, 50, 200);
      const page = queryLimit(query.page, 1);
      const skip = Number.parseInt(query.skip ?? 'NaN', 10);
      const resolvedSkip = Number.isNaN(skip) ? (page - 1) * limit : Math.max(skip, 0);
      // A `to` of a calendar day alone (the date picker's last day) runs to the end of that day.
      const range = parseDateQueryRange(query, { toEndOfDay: true });
      if ('error' in range) return reply.code(400).send({ error: range.error });
      const from = dateOf(range.from);
      const to = dateOf(range.to);

      const text = (value: string | undefined) => (typeof value === 'string' ? value.trim().slice(0, 200) || undefined : undefined);
      const countFilter: McpRequestLogFilter = {
        from,
        keyword: query.keyword?.trim() || undefined,
        status: query.status,
        to,
        toolName: text(query.toolName),
        outcome: query.outcome as McpRequestLogFilter['outcome'],
        callerType: query.callerType as McpCallerType | undefined,
        callerUserId: text(query.callerUserId),
        callerTokenId: text(query.callerTokenId),
      };

      const [logs, total] = await Promise.all([
        listMcpRequestLogs(session.tenantDbName, server, { ...countFilter, limit, skip: resolvedSkip }),
        countMcpRequestLogs(session.tenantDbName, server, countFilter),
      ]);

      return reply.code(200).send({
        limit,
        callers: await resolveMcpLogCallers(session.tenantDbName, session.tenantId, logs),
        logs: await logRowsForViewer(request, session, projectId, logs, [server]),
        page,
        total,
        totalPages: Math.max(Math.ceil(total / limit), 1),
      });
    } catch (error) {
      logger.error('List MCP server logs error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Internal error',
        });
    }
  }));

  // Playground: test-execute one of the server's tools from the dashboard.
  app.post('/mcp/:id/execute', withApiRequestContext(async (request, reply) => {
    try {
      const { projectId, session } = await requireProjectContextForRequest(request);
      const { id } = request.params as { id: string };
      const body = readJsonBody<Record<string, unknown>>(request);

      const toolName = typeof body.tool === 'string'
        ? body.tool
        : typeof body.toolName === 'string'
          ? body.toolName
          : '';
      if (!toolName.trim()) {
        return reply.code(400).send({ error: '"tool" is required' });
      }

      const args = (body.arguments ?? body.args ?? {}) as Record<string, unknown>;

      const server = await serverInProjectScope(session.tenantDbName, id, projectId);
      if (!server) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }
      // The server's access list is a boundary here too: an administrator it does not admit cannot run its tools from
      // the playground either. Asked before anything is logged or run; an outage answers 503 (thrown, mapped below).
      const access = await sessionMayUseServer(request, session, server);
      if (!access.allowed) return reply.code(403).send(access.body);
      if (server.status !== 'active') {
        return reply.code(400).send({ error: 'MCP server is disabled' });
      }

      // Playground JSON editor: caller-supplied runtime context, filtered by
      // the server's opt-in policy exactly like the external surfaces.
      const runtimeContext = buildRuntimeContextFromRequest(body.runtime_context, request.headers, {
        userId: session.userId,
        source: 'playground',
      });
      const runtimeHeaders = resolveRuntimeHeaders(
        runtimeContext,
        'mcp',
        server.key,
        runtimeHeaderPolicyFromMetadata(server.metadata),
      );
      const runtimeAuth = describeRuntimeAuth(runtimeContext, runtimeHeaders);
      const secretValues = mcpRequestSecretValues(server, runtimeHeaders);

      await logMcpAuditDurable(session.tenantDbName, {
        tenantId: session.tenantId,
        projectId: server.projectId,
        serverId: id,
        serverKey: server.key,
        action: 'playground_execute',
        changes: { tool: { to: toolName } },
        performedBy: session.userId,
        ipAddress: getClientIp(request),
        userAgent: typeof request.headers['user-agent'] === 'string'
          ? request.headers['user-agent'].slice(0, 300)
          : undefined,
      });

      try {
        const { result, latencyMs } = await executeMcpTool(
          server,
          toolName,
          args,
          runtimeHeaders,
          consoleIdentityCallerOf(runtimeContext, { projectId: server.projectId }),
        );

        void logMcpRequest(session.tenantDbName, {
          tenantId: session.tenantId,
          projectId: server.projectId,
          serverId: String(server._id),
          serverKey: server.key,
          toolName,
          status: 'success',
          latencyMs,
          requestPayload: {
            tool: toolName,
            arguments: args,
            ...(runtimeAuth ? { _runtimeAuth: runtimeAuth } : {}),
          },
          responsePayload: typeof result === 'object' ? result as Record<string, unknown> : { value: result },
          callerType: 'dashboard',
          callerUserId: session.userId,
          transport: 'rest',
          sourceType: resolveSourceType(server),
        }, secretValues);

        return reply.code(200).send({ result, latencyMs });
      } catch (execError) {
        const message = execError instanceof Error ? execError.message : 'Execution failed';
        void logMcpRequest(session.tenantDbName, {
          tenantId: session.tenantId,
          projectId: server.projectId,
          serverId: String(server._id),
          serverKey: server.key,
          toolName,
          status: 'error',
          latencyMs: 0,
          requestPayload: {
            tool: toolName,
            arguments: args,
            ...(runtimeAuth ? { _runtimeAuth: runtimeAuth } : {}),
          },
          errorMessage: message,
          callerType: 'dashboard',
          callerUserId: session.userId,
          transport: 'rest',
          sourceType: resolveSourceType(server),
        }, secretValues);
        // An OAuth upstream nobody has connected (or whose sign-in ended): a structured answer the page turns into "Connect".
        if (isMcpOAuthRequiredError(execError) || isMcpOAuthRequiredMessage(message)) {
          // A call that ran on another node carries the text only.
          return reply.code(409).send({
            error: message,
            code: MCP_OAUTH_REQUIRED_CODE,
            ...(isMcpOAuthRequiredError(execError) ? { detail: execError.detail } : {}),
          });
        }
        // A rate limit set on the server or the tool (also from a call that ran on another node: text only).
        const retryAfter = mcpRateLimitRetryAfter(execError);
        if (retryAfter !== null) {
          return reply.code(429).header('Retry-After', String(retryAfter)).send({ error: message });
        }
        // A member of a composite server refused the person (its own access list; also from a call that ran on another node).
        if (isMcpMemberAccessDenial(execError)) return reply.code(403).send({ error: message });
        return reply.code(isQuotaExceededError(execError) ? 429 : 500).send({ error: message });
      }
    } catch (error) {
      logger.error('Execute MCP tool error', { error });
      return sendProjectContextError(reply, error)
        ?? reply.code(500).send({
          error: error instanceof Error ? error.message : 'Internal error',
        });
    }
  }));
};
