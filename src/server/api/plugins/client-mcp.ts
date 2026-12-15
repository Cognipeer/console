import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { parseAccessListInput } from '@/lib/iam/accessList';
import { isToolOutput, toMcpCallResult } from '@/lib/services/tools/toolOutput';
import type {
  IMcpAuthConfig,
  IMcpServer,
  McpAuthType,
} from '@/lib/database';
import type { SpecFormatHint } from '@/lib/services/specImport';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { ApiTokenAuthError, type ApiTokenContext } from '@/lib/services/apiTokenAuth';
import { getRequiredPermissionLevel } from '@/lib/security/rbac';
import { headerAuthAccepts, resolveHeaderAuth } from '@/lib/services/mcp/headerAuth';
import {
  consoleIdentityCallerOf,
  isConsoleIdentityRefusal,
} from '@/lib/iam/consoleIdentity';
import { maskSecretValues } from '@/lib/services/logRedaction';
import {
  createMcpServer,
  deleteMcpServer,
  executeMcpTool,
  getMcpServerByKey,
  isMcpOAuthRequiredError,
  isMcpServerChangedError,
  isMcpServerConfigError,
  isMcpToolInputError,
  isMcpUnknownToolError,
  listEnabledMcpTools,
  mcpInstructionsInputError,
  mcpOAuthConnectUrl,
  mcpOAuthConnectUrlFor,
  mcpOAuthRequiredOfMessage,
  mcpRateLimitRetryAfter,
  resolveMcpInstructions,
  listMcpToolDescriptors,
  logMcpRequest,
  mcpRequestSecretValues,
  refreshMcpServerTools,
  resolveExposure,
  resolveSourceType,
  serializeMcpServer,
  updateMcpServer,
} from '@/lib/services/mcp';
import type { McpOAuthRequiredReason, UpdateMcpServerInput } from '@/lib/services/mcp';
import { withCurrentKnowledgeFilters } from '@/lib/services/mcp/servedKnowledgeTools';
import { sendSseResponse, tokenSsePrincipal } from '@/lib/services/mcp/sseSessionManager';
import {
  buildRuntimeContextFromRequest,
  describeRuntimeAuth,
  resolveRuntimeHeaders,
  runtimeHeaderPolicyFromMetadata,
  type AgentRuntimeContext,
} from '@/lib/services/runtimeContext';
import { mcpSandboxRunner } from '@/enterprise/registry';
import { isQuotaExceededError, quotaExceededBody } from '@/lib/quota/serviceQuota';
import { isTenantModuleLicensed } from '@/lib/license/tenantLicense';
import { notInInstallationMessage, packageUpgradeMessage, PERSISTENT_SANDBOX } from '@/lib/license/packageMessages';
import {
  getApiTokenContextForRequest,
  RbacAuthorizationError,
  readJsonBody,
  serviceActionAllowedForRequest,
  withClientApiRequestContext,
} from '../fastify-utils';
import {
  isMcpStoredSecretsMoveForbiddenError,
  mcpStoredSecretsMoveForbiddenBody,
} from '@/lib/services/mcp/storedSecretsGuard';
import { isMcpCapabilityForbiddenError } from '@/lib/services/mcp/capabilityGate';
import {
  MCP_HEADER_TOKEN_NOT_SCOPED_CODE,
  MCP_HEADER_TOKEN_NOT_SCOPED_MESSAGE,
  isMcpOnlyScope,
  mcpHeaderAuthRouteConfig,
  mcpHeaderLogCredential,
  noteMcpHeaderRefusal,
} from '../mcpHeaderCredential';
import {
  lookupMessageSession,
  mcpOriginGuard,
  readJsonObjectBody,
  readJsonRpcRequest,
  sendSessionNotFound,
  startMcpSseResponse,
} from '../mcpTransport';
import {
  MCP_PROTOCOL_VERSION,
  PUBLIC_EXPOSURE_FORBIDDEN_ERROR,
  SERVER_VERSION,
  INVALID_AUTH_TYPE_ERROR,
  VALID_AUTH_TYPES,
  auditContextFor,
  connectorSecretAdminRequiredBody,
  connectorSecretRevivedBy,
  jsonRpcError,
  jsonRpcOk,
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
import { mayUseServer, tokenServerLimit } from '../utils/mcpServerAccess';
import { isMcpMemberAccessDenial } from '@/lib/services/mcp/serverAccess';

const logger = createLogger('api:client-mcp');

/**
 * A server of the project by key, as the client API serves it: an agent's own server (`owner`) is part of that agent
 * and is never served, changed or deleted here, so it answers like an unknown key.
 */
async function sharedServerByKey(tenantDbName: string, serverKey: string, projectId: string | undefined) {
  const server = await getMcpServerByKey(tenantDbName, serverKey, projectId);
  return server && !server.owner ? server : null;
}

type TokenContext = Awaited<ReturnType<typeof getApiTokenContextForRequest>>;

/** The server record the header-credential gate vetted for a request, served again by the handler (no second read). */
const vettedServers = new WeakMap<FastifyRequest, IMcpServer>();

/**
 * Gate of a call whose API token arrived in a custom header (see `mcpHeaderCredential.ts`); runs right after the token
 * was verified, for every request of the channel (ping and notifications too). The server of the URL, in the token's
 * project, must have header authentication switched on under exactly the name the token came in. A credential pasted
 * into a third-party connector is a shared, long-lived secret, so the token must also be limited to this one server
 * and to the MCP service (service permissions that grant nothing on any other service).
 *
 * Every refusal but the last answers like a bad token (401 `Invalid API token`): which of "off", "another name", "no
 * such server" and "this token cannot reach it" it was stays in the audit row and one throttled log line. Whether the
 * token can reach the server is decided BEFORE its breadth: only a caller that proved a valid token, the right server,
 * the right header name and access to that server is told its token is too broad (403), so the answer says nothing
 * about a server the token has no business with. A token that is exactly as narrow as required needs no further
 * question here: its access to the server is decided by the handler, as for a Bearer call.
 */
async function headerCredentialGate(
  request: FastifyRequest,
  auth: ApiTokenContext,
  via: { headerName: string },
): Promise<void> {
  const { serverKey } = request.params as { serverKey: string };
  const refuse = (reason: 'server_not_found' | 'not_enabled' | 'name_mismatch' | 'server_not_reachable'): never => {
    noteMcpHeaderRefusal(request, reason, { tenantId: auth.tenantId, serverKey });
    throw new ApiTokenAuthError('Invalid API token', 401);
  };

  let server: IMcpServer | null;
  try {
    server = await sharedServerByKey(auth.tenantDbName, serverKey, auth.projectId);
  } catch (error) {
    logger.warn('Unable to read the MCP server for a header credential', { error });
    throw new ApiTokenAuthError('Unable to verify API token', 503);
  }
  if (!server) return refuse('server_not_found');
  if (!headerAuthAccepts(server, via.headerName)) {
    return refuse(resolveHeaderAuth(server.exposure) ? 'name_mismatch' : 'not_enabled');
  }

  // A token limited to other servers does not reach this one.
  const serverId = String(server._id);
  const limit = tokenServerLimit(auth)?.map(String) ?? null;
  if (limit && !limit.includes(serverId)) return refuse('server_not_reachable');

  // Limited to THIS server (a list that also names other servers reaches more than this one) and to the MCP service.
  const limitedToThisServer = limit !== null && new Set(limit).size === 1;
  if (!limitedToThisServer || !isMcpOnlyScope(auth.tokenRecord.servicePermissions)) {
    // Too broad. Whether it may use the MCP service and this server at all is the question a Bearer call would be
    // refused or answered "not found" on: no (the service level, the server's access list), no hint either.
    if (!(await tokenMayReachServer(request, auth, server))) return refuse('server_not_reachable');
    noteMcpHeaderRefusal(request, 'token_not_scoped', { tenantId: auth.tenantId, serverKey });
    throw new ApiTokenAuthError(MCP_HEADER_TOKEN_NOT_SCOPED_MESSAGE, 403, MCP_HEADER_TOKEN_NOT_SCOPED_CODE);
  }
  vettedServers.set(request, server);
}

/**
 * Whether the token's owner may use the MCP service for this request and this server: the level a call of this method
 * needs (the policy engine, asked quietly: no refusal is recorded for a question that only shapes an answer) and the
 * server's access list.
 */
async function tokenMayReachServer(request: FastifyRequest, auth: ApiTokenContext, server: IMcpServer): Promise<boolean> {
  const needed = getRequiredPermissionLevel(request.method, 'mcp');
  if (!(await serviceActionAllowedForRequest(request, 'mcp', needed === 'none' ? 'read' : needed))) return false;
  return mayUseServer(auth, server);
}

/**
 * A server the token may CHANGE, DELETE or refresh: a token limited to some servers reaches only those, for these
 * routes as for a call. A server outside the limit answers like an unknown key.
 */
async function manageableServerByKey(
  ctx: TokenContext,
  serverKey: string,
  /** The record the header-credential gate already read and vetted for this request (see `callableServerByKey`). */
  vetted?: IMcpServer,
): Promise<IMcpServer | null> {
  const server = vetted ?? await sharedServerByKey(ctx.tenantDbName, serverKey, ctx.projectId);
  if (!server) return null;
  const limit = tokenServerLimit(ctx);
  return !limit || limit.includes(String(server._id)) ? server : null;
}

/**
 * A server the token may CALL (initialize, tools/list, tools/call, execute, SSE). A token limited to some servers
 * serves only those, and the server's access list decides for the person the call is made for (the token's owner,
 * or the delegated person), as it does for an agent run. A server the caller may not use answers like an unknown key.
 */
async function callableServerByKey(
  ctx: TokenContext,
  serverKey: string,
  /** The request, for a call that came through the header channel: its gate's vetted record is served, not a second read. */
  request?: FastifyRequest,
): Promise<IMcpServer | null> {
  const server = await manageableServerByKey(ctx, serverKey, request ? vettedServers.get(request) : undefined);
  if (!server) return null;
  return (await mayUseServer(ctx, server)) ? server : null;
}

const VALID_SOURCE_TYPES = ['openapi', 'remote', 'stdio'] as const;

const SERVER_LIMITED_TOKEN_CREATE_ERROR = 'This token is limited to specific MCP servers and cannot create new ones';

/** The 402 text of a stdio server set to run in a sandbox when the build or the license package has no sandbox. */
function sandboxExecutionUnavailableMessage(): string {
  return mcpSandboxRunner.current
    ? packageUpgradeMessage(PERSISTENT_SANDBOX)
    : notInInstallationMessage(PERSISTENT_SANDBOX);
}

const STDIO_SUBPROCESS_FORBIDDEN_ERROR =
  'Creating or editing a stdio MCP server with subprocess execution requires elevated "mcp" '
  + 'admin permission. Ask a tenant owner/admin, or have one grant your account (or token) '
  + 'admin-level MCP permission.';

/** Resolve caller-supplied headers against the server's opt-in policy. */
function resolveMcpRuntimeHeaders(
  server: IMcpServer,
  runtimeContext: AgentRuntimeContext | undefined,
): Record<string, string> | undefined {
  return resolveRuntimeHeaders(
    runtimeContext,
    'mcp',
    server.key,
    runtimeHeaderPolicyFromMetadata(server.metadata),
  );
}

/** The MCP transport routes: browser pages may call them only from an allowed origin. */
const TRANSPORT_ROUTE = { onRequest: mcpOriginGuard };

/**
 * The three MCP PROTOCOL routes (message, POST sse, GET sse): the only routes that accept an API token in a custom
 * header (`config.mcpHeaderAuth`, read by the global hook). Separate from `TRANSPORT_ROUTE`, which the console server
 * and the execute routes share and which must stay without the flag. A fresh config object per route.
 */
const headerAuthRoute = () => ({ ...TRANSPORT_ROUTE, config: mcpHeaderAuthRouteConfig() });

function protocolEnabled(server: IMcpServer, protocol: 'streamable-http' | 'sse'): boolean {
  return resolveExposure(server).protocols.includes(protocol);
}

interface CallerInfo {
  tokenId?: string;
  userId?: string;
}

async function runToolCall(
  server: IMcpServer,
  toolName: string,
  args: Record<string, unknown>,
  log: {
    tenantDbName: string;
    tenantId: string;
    projectId?: string;
    transport: 'rest' | 'jsonrpc' | 'sse';
    caller: CallerInfo;
    sessionId?: string;
    runtimeContext?: AgentRuntimeContext;
    /** The JSON-RPC `params._meta` of a `tools/call`, raw; the log write bounds and scrubs it. */
    clientMeta?: unknown;
    /** Set when the API token came through a custom header: the channel and the header NAME, recorded as `_credential`. */
    credential?: { channel: 'header'; header: string };
  },
): Promise<
  | { ok: true; result: unknown; latencyMs: number }
  /**
   * `inputError`: the call itself was wrong (unknown tool, bad argument), as opposed to failing.
   * `unknownTool`: the input error is a tool name the server does not advertise.
   * `refused`: the server takes Console identity and there was no person to mint a token for, or a member of the
   * composite server refused the person the call is made for (its access list, `serverAccess.ts`).
   */
  | {
    ok: false;
    error: string;
    inputError: boolean;
    unknownTool: boolean;
    refused: boolean;
    quotaExceeded?: boolean;
    /** A rate limit set on the server or the tool refused the call: seconds until it may be tried again. */
    rateLimited?: { retryAfterSeconds: number };
    /** An OAuth upstream has no usable connection for this call (see `authRequiredOf`). */
    authRequired?: AuthRequiredInfo;
  }
> {
  const runtimeHeaders = resolveMcpRuntimeHeaders(server, log.runtimeContext);
  // Header names only — values never reach the log payload.
  const runtimeAuth = describeRuntimeAuth(log.runtimeContext, runtimeHeaders);
  // Values (runtime headers + static upstream credential) that must be scrubbed
  // from an echoed response before it is persisted.
  const secretValues = mcpRequestSecretValues(server, runtimeHeaders);
  // Only the host's `_meta` is recorded here, not who called: the address and
  // user agent stay out of token-caller rows.
  const logOptions = log.clientMeta === undefined ? undefined : { client: { meta: log.clientMeta } };
  try {
    const { latencyMs, result } = await executeMcpTool(
      server,
      toolName,
      args,
      runtimeHeaders,
      consoleIdentityCallerOf(log.runtimeContext, { projectId: log.projectId ?? server.projectId }),
    );
    void logMcpRequest(log.tenantDbName, {
      tenantId: log.tenantId,
      projectId: log.projectId,
      serverId: String(server._id),
      serverKey: server.key,
      toolName,
      status: 'success',
      latencyMs,
      requestPayload: {
        tool: toolName,
        arguments: args,
        ...(runtimeAuth ? { _runtimeAuth: runtimeAuth } : {}),
        ...(log.credential ? { _credential: log.credential } : {}),
      },
      responsePayload: typeof result === 'object' && result !== null
        ? result as Record<string, unknown>
        : { value: result },
      callerTokenId: log.caller.tokenId,
      callerUserId: log.caller.userId,
      callerType: 'api',
      transport: log.transport,
      sourceType: resolveSourceType(server),
      sessionId: log.sessionId,
    }, secretValues, logOptions);
    return { ok: true, result, latencyMs };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : 'Tool execution failed';
    void logMcpRequest(log.tenantDbName, {
      tenantId: log.tenantId,
      projectId: log.projectId,
      serverId: String(server._id),
      serverKey: server.key,
      toolName,
      status: 'error',
      latencyMs: 0,
      requestPayload: {
        tool: toolName,
        arguments: args,
        ...(runtimeAuth ? { _runtimeAuth: runtimeAuth } : {}),
        ...(log.credential ? { _credential: log.credential } : {}),
      },
      errorMessage,
      callerTokenId: log.caller.tokenId,
      callerUserId: log.caller.userId,
      callerType: 'api',
      transport: log.transport,
      sourceType: resolveSourceType(server),
      sessionId: log.sessionId,
    }, secretValues, logOptions);
    const rateLimitRetryAfter = mcpRateLimitRetryAfter(error);
    const authRequired = authRequiredOf(error, server);
    // Where THIS person connects their account: their portal when they have one (a portal user never sees the Console).
    if (authRequired?.connectUrl) {
      authRequired.connectUrl = await mcpOAuthConnectUrlFor({
        tenantId: log.tenantId,
        tenantDbName: log.tenantDbName,
        ...(log.caller.userId ? { userId: log.caller.userId } : {}),
        serverId: String(server._id),
      });
    }
    return {
      ok: false,
      // The executors mask what they throw; this is the same scrub once more on
      // the way out, for errors that did not come through them.
      error: maskSecretValues(errorMessage, secretValues, { maxChars: getConfig().mcp.errorMessageMaxChars }),
      inputError: isMcpToolInputError(error),
      unknownTool: isMcpUnknownToolError(error),
      refused: isConsoleIdentityRefusal(error) || isMcpMemberAccessDenial(error),
      ...(isQuotaExceededError(error) ? { quotaExceeded: true } : {}),
      ...(rateLimitRetryAfter !== null ? { rateLimited: { retryAfterSeconds: rateLimitRetryAfter } } : {}),
      ...(authRequired ? { authRequired } : {}),
    };
  }
}

/** What an MCP client is told when an OAuth upstream has no usable connection for the call. */
interface AuthRequiredInfo {
  reason: McpOAuthRequiredReason;
  ownerType: 'tenant' | 'user';
  serverKey: string;
  /**
   * Where the person connects their own account, signed in as themselves: a portal of theirs that uses the server
   * ("Connected accounts" there), else the Console's "My connections". Only for a person's own connection that a
   * sign-in fixes. It carries no state: the sign-in is started from that session.
   */
  connectUrl?: string;
}

/** The `_meta` key of the structured `auth_required` outcome in a `tools/call` result. */
const AUTH_REQUIRED_META = 'io.cognipeer/auth_required';

function authRequiredOf(error: unknown, server: IMcpServer): AuthRequiredInfo | null {
  const detail = isMcpOAuthRequiredError(error)
    ? error.detail
    // A call routed to another node comes back as its message only.
    : error instanceof Error ? mcpOAuthRequiredOfMessage(error.message) : null;
  if (!detail) return null;
  const fixedBySignIn = detail.ownerType === 'user' && (detail.reason === 'not_connected' || detail.reason === 'needs_reauth');
  return {
    reason: detail.reason,
    ownerType: detail.ownerType,
    serverKey: server.key,
    ...(fixedBySignIn && server._id ? { connectUrl: mcpOAuthConnectUrl(String(server._id)) } : {}),
  };
}

/**
 * The `auth_required` outcome for the caller: without the link when the person cannot sign in to Cognipeer (an
 * external account of a host application acts through delegation only), and the text the model reads with it.
 */
function authRequiredFor(ctx: TokenContext, info: AuthRequiredInfo, message: string): { info: AuthRequiredInfo; text: string } {
  const external = ctx.delegation?.state === 'active' && ctx.delegation.kind === 'external';
  if (external || !info.connectUrl) {
    const text = external && info.ownerType === 'user'
      ? `${message} The person this call is made for cannot connect an account here.`
      : message;
    return { info: { reason: info.reason, ownerType: info.ownerType, serverKey: info.serverKey }, text };
  }
  return {
    info,
    text: `${message} Open ${info.connectUrl}, sign in as yourself, connect your account there, then call the tool again.`,
  };
}

/**
 * What of a call's `_meta` goes to the request log. `runtime_context` is this
 * gateway's own channel for runtime headers; it is recorded as header names
 * only (`_runtimeAuth`), so its values must not come back in through here.
 */
function loggableClientMeta(meta: unknown): unknown {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return meta;
  const rest = { ...(meta as Record<string, unknown>) };
  delete rest.runtime_context;
  return rest;
}

/**
 * Handle a single JSON-RPC message for the client MCP gateway.
 *
 * Shared by the `/message` endpoint (SSE transport when a `sessionId` is
 * present, streamable-HTTP when it is not) and the POST handler on `/sse`
 * (streamable HTTP). Modern MCP clients speak streamable HTTP first and POST
 * their JSON-RPC to the very URL they would open an SSE stream on — so the
 * advertised `/sse` URL must accept POST too, or those clients fail their
 * streamable-HTTP attempt (404) before falling back to SSE.
 */
async function handleClientMcpMessage(request: FastifyRequest, reply: FastifyReply) {
  const ctx = await getApiTokenContextForRequest(request);
  const { serverKey } = request.params as { serverKey: string };
  // A message that names an SSE session is delivered into that stream — only
  // when this token opened it, on this server.
  const lookup = lookupMessageSession(request, {
    tenantId: ctx.tenantId,
    projectId: ctx.projectId,
    serverKey,
    principal: tokenSsePrincipal(ctx.tokenRecord._id?.toString(), ctx.tokenRecord.userId),
  });
  if (lookup.kind === 'unknown') return sendSessionNotFound(reply);
  const session = lookup.kind === 'session' ? lookup.session : null;
  const sessionId = lookup.kind === 'session' ? lookup.sessionId : undefined;

  const parsed = readJsonRpcRequest(request);
  if (!parsed.ok) {
    const errorPayload = jsonRpcError(null, parsed.code, parsed.message);
    if (session && sessionId) {
      sendSseResponse(sessionId, errorPayload);
      return reply.code(202).send();
    }
    return reply.code(400).send(errorPayload);
  }
  const body = parsed.body;

  const { id = null, method } = body;
  if (typeof method !== 'string' || method === '') {
    const errorPayload = jsonRpcError(id, -32600, 'Invalid Request: method is required');
    if (session && sessionId) {
      sendSseResponse(sessionId, errorPayload);
      return reply.code(400).send(errorPayload);
    }
    return reply.code(400).send(errorPayload);
  }

  const respond = (payload: Record<string, unknown>) => {
    if (session && sessionId) {
      sendSseResponse(sessionId, payload);
      return reply.code(202).send();
    }
    return reply.code(200).send(payload);
  };

  // Direct (sessionless) JSON-RPC = streamable HTTP; via an SSE session
  // the message endpoint belongs to the SSE transport.
  const requiredProtocol = session && sessionId ? 'sse' : 'streamable-http';

  if (method === 'initialize') {
    const server = await callableServerByKey(ctx, serverKey, request);
    if (!server) {
      return respond(jsonRpcError(id, -32001, 'MCP server not found'));
    }
    if (!protocolEnabled(server, requiredProtocol)) {
      return respond(jsonRpcError(id, -32003, `${requiredProtocol} access is disabled for this MCP server`));
    }
    const instructions = resolveMcpInstructions(server);
    return respond(jsonRpcOk(id, {
      capabilities: {
        tools: { listChanged: false },
      },
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: getConfig().mcp.serverInfoName, version: SERVER_VERSION },
      ...(instructions ? { instructions } : {}),
    }));
  }

  if (method === 'notifications/initialized') {
    return reply.code(202).send();
  }

  if (method === 'ping') {
    return respond(jsonRpcOk(id, {}));
  }

  if (method === 'tools/list') {
    const server = await callableServerByKey(ctx, serverKey, request);
    if (!server) {
      return respond(jsonRpcError(id, -32001, 'MCP server not found'));
    }
    if (!protocolEnabled(server, requiredProtocol)) {
      return respond(jsonRpcError(id, -32003, `${requiredProtocol} access is disabled for this MCP server`));
    }

    return respond(jsonRpcOk(id, {
      tools: listMcpToolDescriptors(await withCurrentKnowledgeFilters(ctx.tenantDbName, server)),
    }));
  }

  if (method === 'tools/call') {
    const toolName = typeof body.params?.name === 'string' ? body.params.name : '';
    const args = body.params?.arguments && typeof body.params.arguments === 'object'
      ? body.params.arguments as Record<string, unknown>
      : {};

    if (!toolName) {
      return respond(jsonRpcError(id, -32602, 'Invalid params: "name" is required'));
    }

    const server = await callableServerByKey(ctx, serverKey, request);
    if (!server) {
      return respond(jsonRpcError(id, -32001, 'MCP server not found'));
    }
    if (server.status !== 'active') {
      return respond(jsonRpcError(id, -32002, 'MCP server is disabled'));
    }
    if (!protocolEnabled(server, requiredProtocol)) {
      return respond(jsonRpcError(id, -32003, `${requiredProtocol} access is disabled for this MCP server`));
    }

    // MCP convention: request-scoped extras ride in params._meta.
    const meta = body.params?._meta as Record<string, unknown> | undefined;
    const outcome = await runToolCall(server, toolName, args, {
      tenantDbName: ctx.tenantDbName,
      tenantId: ctx.tenantId,
      projectId: ctx.projectId,
      transport: session && sessionId ? 'sse' : 'jsonrpc',
      caller: {
        tokenId: ctx.tokenRecord._id?.toString(),
        userId: ctx.user?._id?.toString(),
      },
      sessionId: sessionId ?? undefined,
      clientMeta: loggableClientMeta(meta),
      credential: mcpHeaderLogCredential(request),
      runtimeContext: buildRuntimeContextFromRequest(meta?.runtime_context, request.headers, {
        userId: ctx.user?._id?.toString(),
        tokenId: ctx.tokenRecord._id?.toString(),
        source: 'mcp',
      }),
    });

    if (outcome.ok) {
      if (isToolOutput(outcome.result)) {
        return respond(jsonRpcOk(id, toMcpCallResult(outcome.result, MCP_PROTOCOL_VERSION)));
      }
      return respond(jsonRpcOk(id, {
        content: [
          {
            text: typeof outcome.result === 'string' ? outcome.result : JSON.stringify(outcome.result),
            type: 'text',
          },
        ],
        isError: false,
      }));
    }
    if (outcome.quotaExceeded && !(session && sessionId)) {
      return reply.code(429).send(jsonRpcError(id, -32000, outcome.error));
    }
    // An unknown tool is a malformed call. Anything else — a bad argument
    // included — is a failed call whose message the model reads and can act on.
    if (outcome.unknownTool) {
      return respond(jsonRpcError(id, -32602, outcome.error));
    }
    // No usable OAuth connection upstream: a failed call the model can explain, with where to connect and a
    // structured outcome for a client that wants to open the link itself (`_meta`).
    if (outcome.authRequired) {
      const { info, text } = authRequiredFor(ctx, outcome.authRequired, outcome.error);
      return respond(jsonRpcOk(id, {
        content: [{ text, type: 'text' }],
        isError: true,
        _meta: { [AUTH_REQUIRED_META]: info },
      }));
    }
    return respond(jsonRpcOk(id, {
      content: [
        {
          text: outcome.error,
          type: 'text',
        },
      ],
      isError: true,
    }));
  }

  return respond(jsonRpcError(id, -32601, `Method not found: ${method.slice(0, 100)}`));
}

export const clientMcpApiPlugin: FastifyPluginAsync = async (app) => {
  app.post('/client/v1/mcp/:serverKey/execute', TRANSPORT_ROUTE, withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { serverKey } = request.params as { serverKey: string };
      const server = await callableServerByKey(ctx, serverKey);

      if (!server) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      if (server.status !== 'active') {
        return reply.code(403).send({ error: 'MCP server is disabled' });
      }

      if (!protocolEnabled(server, 'streamable-http')) {
        return reply.code(403).send({ error: 'HTTP access is disabled for this MCP server' });
      }

      const body = readJsonObjectBody<Record<string, unknown>>(request);
      if (!body) {
        return reply.code(400).send({ error: 'A JSON object body is required' });
      }
      if (typeof body.tool !== 'string' || body.tool.trim() === '') {
        return reply.code(400).send({ error: '"tool" is required' });
      }

      const args = body.arguments && typeof body.arguments === 'object'
        ? body.arguments as Record<string, unknown>
        : {};

      const outcome = await runToolCall(server, body.tool, args, {
        tenantDbName: ctx.tenantDbName,
        tenantId: ctx.tenantId,
        projectId: ctx.projectId,
        transport: 'rest',
        caller: {
          tokenId: ctx.tokenRecord._id?.toString(),
          userId: ctx.user?._id?.toString(),
        },
        runtimeContext: buildRuntimeContextFromRequest(body.runtime_context, request.headers, {
          userId: ctx.user?._id?.toString(),
          tokenId: ctx.tokenRecord._id?.toString(),
          source: 'mcp',
        }),
      });

      if (!outcome.ok) {
        if (outcome.quotaExceeded) return reply.code(429).send(quotaExceededBody({ message: outcome.error }));
        if (outcome.rateLimited) {
          return reply.code(429).header('Retry-After', String(outcome.rateLimited.retryAfterSeconds)).send({ error: outcome.error });
        }
        if (outcome.authRequired) {
          const { info, text } = authRequiredFor(ctx, outcome.authRequired, outcome.error);
          return reply.code(409).send({ error: text, code: 'auth_required', authRequired: info });
        }
        return reply.code(outcome.refused ? 403 : outcome.inputError ? 400 : 502).send({ error: outcome.error });
      }

      return reply.code(200).send({
        metadata: {
          latencyMs: outcome.latencyMs,
          server: server.key,
          tool: body.tool,
        },
        result: outcome.result,
      });
    } catch (error) {
      logger.error('Client MCP execute error', { error });
      return reply.code(500).send({
        error: error instanceof Error ? error.message : 'Internal error',
      });
    }
  }));

  app.get('/client/v1/mcp/:serverKey/execute', TRANSPORT_ROUTE, withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { serverKey } = request.params as { serverKey: string };
      const server = await callableServerByKey(ctx, serverKey);

      if (!server) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      // `server` carries the tool definitions too, so both come from the same record.
      const served = await withCurrentKnowledgeFilters(ctx.tenantDbName, server);
      // A token that may only read sees the server's URL and launch arguments masked; one that may edit sees them as stored.
      const canEdit = await requestHasMcpWrite(request, ctx.projectId);
      return reply.code(200).send({
        server: serializeMcpServer(served, { locators: canEdit ? 'full' : 'masked' }),
        tools: listEnabledMcpTools(served),
      });
    } catch (error) {
      // The question could not be decided (503): answered as the gate answers it.
      if (error instanceof RbacAuthorizationError) throw error;
      logger.error('Client MCP list tools error', { error });
      return reply.code(500).send({
        error: error instanceof Error ? error.message : 'Internal error',
      });
    }
  }));

  app.post('/client/v1/mcp/:serverKey/message', headerAuthRoute(), withClientApiRequestContext(async (request, reply) => {
    try {
      return await handleClientMcpMessage(request, reply);
    } catch (error) {
      logger.error('Client MCP message handler error', { error });
      return reply.code(500).send(jsonRpcError(null, -32603, 'Internal error'));
    }
  }, { headerCredentialGate }));

  // Streamable HTTP transport: modern MCP clients POST JSON-RPC to the same URL
  // they open the SSE stream on (the advertised `/sse` URL). Without this POST
  // handler such a client's streamable-HTTP attempt 404s (falling through to
  // the Next.js app) before it can fall back to the GET SSE transport below.
  app.post('/client/v1/mcp/:serverKey/sse', headerAuthRoute(), withClientApiRequestContext(async (request, reply) => {
    try {
      return await handleClientMcpMessage(request, reply);
    } catch (error) {
      logger.error('Client MCP streamable-http handler error', { error });
      return reply.code(500).send(jsonRpcError(null, -32603, 'Internal error'));
    }
  }, { headerCredentialGate }));

  // `exposeHeadRoute: false`: a HEAD request must not open a stream (and so a
  // session) it would never read.
  app.get('/client/v1/mcp/:serverKey/sse', { ...headerAuthRoute(), exposeHeadRoute: false }, withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { serverKey } = request.params as { serverKey: string };
      const server = await callableServerByKey(ctx, serverKey, request);

      if (!server) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }
      if (server.status !== 'active') {
        return reply.code(403).send({ error: 'MCP server is disabled' });
      }
      if (!protocolEnabled(server, 'sse')) {
        return reply.code(403).send({ error: 'SSE access is disabled for this MCP server' });
      }

      const tokenId = ctx.tokenRecord._id?.toString();
      return startMcpSseResponse(request, reply, {
        messagePath: `/api/client/v1/mcp/${encodeURIComponent(serverKey)}/message`,
        session: {
          principal: tokenSsePrincipal(tokenId, ctx.tokenRecord.userId),
          projectId: ctx.projectId,
          serverKey,
          tenantDbName: ctx.tenantDbName,
          tenantId: ctx.tenantId,
          tokenId,
        },
        logFields: { serverKey, tenantId: ctx.tenantId },
      });
    } catch (error) {
      logger.error('Client MCP SSE error', { error });
      return reply.code(500).send({ error: 'Internal error' });
    }
  }, { headerCredentialGate }));

  // ── Authoring: create an MCP server definition ──
  // Collection-level path — distinct from the deeper `:serverKey/execute`
  // gateway routes above, so there is no Fastify path collision.
  app.post('/client/v1/mcp', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      // A token limited to some servers works with those servers only; it does not add new ones.
      if (tokenServerLimit(ctx)) {
        return reply.code(403).send({ error: SERVER_LIMITED_TOKEN_CREATE_ERROR });
      }
      const body = readJsonBody<Record<string, unknown>>(request);

      const head = readMcpCreateHead(body, { allowedSourceTypes: VALID_SOURCE_TYPES });
      if (!head.ok) {
        return reply.code(head.status).send({ error: head.error });
      }
      const { sourceType, stdioConfig } = head.value;
      const maskedField = maskedLocatorFieldOf(body);
      if (maskedField) return reply.code(400).send(maskedLocatorBody(maskedField));

      // Package-module sub-feature: persistent sandbox execution needs the
      // runtime seam (enterprise build) AND `sandbox` in the license package.
      // Reject up-front with the same 402 the dashboard uses — it literally
      // cannot run otherwise.
      if (stdioConfig?.executionMode === 'sandbox'
        && !(mcpSandboxRunner.current && await isTenantModuleLicensed(ctx.tenantId, 'sandbox'))) {
        return reply.code(402).send({
          error: sandboxExecutionUnavailableMessage(),
          module: 'sandbox',
          requiresEnterprise: true,
        });
      }

      // Publishing at the public URL is admin-level, like a stdio subprocess.
      if (publishesPublicly(body) && !(await requestHasMcpAdmin(request))) {
        return reply.code(403).send({ error: PUBLIC_EXPOSURE_FORBIDDEN_ERROR });
      }

      const upstream = readMcpUpstreamBody(body, sourceType);
      if (!upstream.ok) {
        return reply.code(upstream.status).send({ error: upstream.error });
      }

      const access = body.access !== undefined ? parseAccessListInput(body.access) : undefined;
      if (access && !access.ok) return reply.code(400).send({ error: access.error });

      const server = await createMcpServer(
        ctx.tenantDbName,
        ctx.tenantId,
        ctx.tokenRecord.userId,
        ctx.projectId,
        {
          ...readMcpCommonCreateFields(body, head.value, upstream.upstreamAuth),
          sourceType: sourceType as 'openapi' | 'remote' | 'stdio',
          ...(access?.ok ? { access: access.access } : {}),
        },
        auditContextFor(request, ctx.tokenRecord.userId),
        {
          capabilities: mcpLaunchCapabilities(request, ctx.projectId),
          canUseWorkloadGrant: () => serviceActionAllowedForRequest(request, 'mcp', 'admin', { projectId: ctx.projectId }),
        },
      );

      // The route's own gate asks for write: the values are shown as stored.
      return reply.code(201).send({ server: serializeMcpServer(server, { locators: 'full' }) });
    } catch (error) {
      if (isMcpCapabilityForbiddenError(error)) {
        return reply.code(403).send(mcpCapabilityForbiddenBody(error, STDIO_SUBPROCESS_FORBIDDEN_ERROR));
      }
      if (isMcpStoredSecretsMoveForbiddenError(error)) return reply.code(403).send(mcpStoredSecretsMoveForbiddenBody(error));
      // The MCP admin or Sandbox question could not be decided (503): answered as the gate answers it.
      if (error instanceof RbacAuthorizationError) throw error;
      if (isMcpServerConfigError(error)) return reply.code(400).send({ error: error.message });
      logger.error('Create client MCP server error', { error });
      return reply.code(500).send({
        error: error instanceof Error ? error.message : 'Internal error',
      });
    }
  }));

  // ── Authoring: update an MCP server definition (project-scoped resolve by key) ──
  app.patch('/client/v1/mcp/:serverKey', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { serverKey } = request.params as { serverKey: string };
      const existing = await manageableServerByKey(ctx, serverKey);
      if (!existing) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      const body = readJsonBody<Record<string, unknown>>(request);
      // What a reader was shown is never written back as the value.
      const maskedField = maskedLocatorFieldOf(body);
      if (maskedField) return reply.code(400).send(maskedLocatorBody(maskedField));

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

      // Same sandbox gate as create (mirrors the dashboard PATCH).
      const nextStdioConfig = body.stdioConfig !== undefined ? parseStdioConfig(body.stdioConfig) : undefined;
      const nextGuardrail = body.guardrail !== undefined ? parseGuardrail(body.guardrail) : undefined;
      if (nextStdioConfig?.executionMode === 'sandbox'
        && !(mcpSandboxRunner.current && await isTenantModuleLicensed(ctx.tenantId, 'sandbox'))) {
        return reply.code(402).send({
          error: sandboxExecutionUnavailableMessage(),
          module: 'sandbox',
          requiresEnterprise: true,
        });
      }

      if (publishesPublicly(body, existing) && !(await requestHasMcpAdmin(request))) {
        return reply.code(403).send({ error: PUBLIC_EXPOSURE_FORBIDDEN_ERROR });
      }

      const security = await readMcpSecurityUpdate(body, {
        tenantDbName: ctx.tenantDbName,
        projectId: existing.projectId ?? ctx.projectId,
      });
      if ('error' in security) return reply.code(400).send({ error: security.error });
      // Trusting the server's own hints lets its tools skip approval: admin. Turning it off is a plain write.
      if (security.fields.trustServerHints === true && !(await requestHasMcpAdmin(request))) {
        return reply.code(403).send({ error: TRUST_SERVER_HINTS_FORBIDDEN_ERROR });
      }
      // A marking that asks for less caution lets a tool skip approval, as trusting the hints does: admin. Marking a tool
      // with more caution is a plain write.
      if (toolAnnotationPatchLowersCaution(existing, body.toolAnnotations, { trustServerHints: security.fields.trustServerHints })
        && !(await requestHasMcpAdmin(request))) {
        return reply.code(403).send({ ...TOOL_ANNOTATIONS_ADMIN_REQUIRED_BODY });
      }
      // An edit that makes header authentication effective while a connector secret is kept (switching it on, or leaving
      // public access with it on) revives that secret: admin. Off, or with no stored secret, is a plain write.
      const revived = await connectorSecretRevivedBy(body, existing, ctx.tenantDbName);
      if (revived && !(await requestHasMcpAdmin(request))) {
        return reply.code(403).send(connectorSecretAdminRequiredBody(revived));
      }
      // Two review decisions take away a safeguard, so they are admin's: switching the change policy to `notify`, and
      // approving a definition or instructions text the scan flagged (also in the same request as an edit that
      // re-discovers the tools). Rejecting and approving a new or changed one on its own stay a plain write.
      const reviewRefusal = reviewAdminRefusalFor(body, security.fields, existing);
      if (reviewRefusal && !(await requestHasMcpAdmin(request))) {
        return reply.code(403).send(reviewRefusal);
      }

      const instructionsError = mcpInstructionsInputError(body.instructions);
      if (instructionsError) return reply.code(400).send({ error: instructionsError });

      const nextAccess = body.access !== undefined ? parseAccessListInput(body.access) : undefined;
      if (nextAccess && !nextAccess.ok) return reply.code(400).send({ error: nextAccess.error });

      const updated = await updateMcpServer(ctx.tenantDbName, String(existing._id), ctx.tokenRecord.userId, {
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
        exposure: body.exposure !== undefined ? parseExposure(body.exposure) : undefined,
        guardrail: nextGuardrail,
        ...(nextAccess?.ok ? { access: nextAccess.access } : {}),
        ...security.fields,
        disabledTools: body.disabledTools as string[] | undefined,
        toolAnnotations: body.toolAnnotations as UpdateMcpServerInput['toolAnnotations'],
        toolDescriptions: body.toolDescriptions as UpdateMcpServerInput['toolDescriptions'],
        instructions: body.instructions as string | null | undefined,
      }, auditContextFor(request, ctx.tokenRecord.userId), {
        canMoveStoredSecrets: () => serviceActionAllowedForRequest(request, 'mcp', 'admin', { projectId: ctx.projectId }),
        capabilities: mcpLaunchCapabilities(request, ctx.projectId),
        // The service is the second line behind the review gate above: it asks again, on the entry as it finds it, for a
        // decision that approves a flagged definition or text or that names what this request itself put there.
        canApproveFlagged: () => requestHasMcpAdmin(request),
        canUseWorkloadGrant: () => serviceActionAllowedForRequest(request, 'mcp', 'admin', { projectId: ctx.projectId }),
      });

      if (!updated) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      // The route's own gate asks for write: the values are shown as stored.
      return reply.code(200).send({ server: serializeMcpServer(updated, { locators: 'full' }) });
    } catch (error) {
      if (isMcpCapabilityForbiddenError(error)) {
        return reply.code(403).send(mcpCapabilityForbiddenBody(error, STDIO_SUBPROCESS_FORBIDDEN_ERROR));
      }
      if (isMcpStoredSecretsMoveForbiddenError(error)) return reply.code(403).send(mcpStoredSecretsMoveForbiddenBody(error));
      // The MCP admin question could not be decided (503): answered as the gate answers it.
      if (error instanceof RbacAuthorizationError) throw error;
      if (isMcpServerChangedError(error)) return reply.code(409).send({ error: error.message, code: error.code });
      if (isMcpServerConfigError(error)) return reply.code(400).send({ error: error.message });
      logger.error('Update client MCP server error', { error });
      return reply.code(500).send({
        error: error instanceof Error ? error.message : 'Internal error',
      });
    }
  }));

  // ── Authoring: delete an MCP server definition (project-scoped resolve by key) ──
  app.delete('/client/v1/mcp/:serverKey', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { serverKey } = request.params as { serverKey: string };
      const existing = await manageableServerByKey(ctx, serverKey);
      if (!existing) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      const deleted = await deleteMcpServer(
        ctx.tenantDbName,
        String(existing._id),
        auditContextFor(request, ctx.tokenRecord.userId),
      );
      if (!deleted) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      return reply.code(200).send({ success: true });
    } catch (error) {
      logger.error('Delete client MCP server error', { error });
      return reply.code(500).send({
        error: error instanceof Error ? error.message : 'Internal error',
      });
    }
  }));

  // ── Authoring: re-run tool discovery against the source ──
  app.post('/client/v1/mcp/:serverKey/refresh-tools', withClientApiRequestContext(async (request, reply) => {
    try {
      const ctx = await getApiTokenContextForRequest(request);
      const { serverKey } = request.params as { serverKey: string };
      const existing = await manageableServerByKey(ctx, serverKey);
      if (!existing) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      const updated = await refreshMcpServerTools(
        ctx.tenantDbName,
        String(existing._id),
        ctx.tokenRecord.userId,
        auditContextFor(request, ctx.tokenRecord.userId),
      );
      if (!updated) {
        return reply.code(404).send({ error: 'MCP server not found' });
      }

      // The route's own gate asks for write: the values are shown as stored.
      return reply.code(200).send({ server: serializeMcpServer(updated, { locators: 'full' }) });
    } catch (error) {
      if (isMcpServerChangedError(error)) return reply.code(409).send({ error: error.message, code: error.code });
      logger.error('Refresh client MCP tools error', { error });
      return reply.code(500).send({
        error: error instanceof Error ? error.message : 'Tool discovery failed',
      });
    }
  }));
};
