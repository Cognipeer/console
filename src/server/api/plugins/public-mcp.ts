/**
 * Public (unauthenticated) MCP endpoints.
 *
 * Servers whose exposure.accessMode is 'public' are reachable without a
 * Cognipeer API token at:
 *
 *   POST /api/public/mcp/:tenantId/:endpointSlug/message   (JSON-RPC / streamable HTTP)
 *   GET  /api/public/mcp/:tenantId/:endpointSlug/sse       (legacy SSE transport)
 *
 * The URL carries the tenant id (opaque) plus the server's random 16-char
 * endpoint slug — the pair is unguessable, but treat it like a webhook URL:
 * anyone who has it can call the tools. Access mode 'token' servers return
 * 404 here regardless of slug knowledge.
 *
 * Because anyone holding the URL can reach these routes, they are bounded:
 * a request rate per client address and endpoint, a request rate per endpoint
 * for all callers together, a body size limit, a cap on the tool calls a
 * tenant has running at once, a cap on open SSE streams, JSON-only POSTs, and
 * error messages that say a call failed without saying what the upstream
 * answered (see docs/guide/configuration.md, "MCP Gateway"). A failed call's
 * detail goes to the tenant's request log; the caller gets the log row's id to
 * quote.
 *
 * A server whose header authentication is on and that has a header secret (headerSecret.ts) is also reachable at the
 * connector URLs
 *
 *   POST /api/public/mcp/connect/:tenantId/:serverId/message
 *   POST /api/public/mcp/connect/:tenantId/:serverId/sse
 *   GET  /api/public/mcp/connect/:tenantId/:serverId/sse
 *
 * for a client that can send one custom header and no API token. Admission is in `mcpConnectorAdmission.ts` (the routes'
 * `onRequest`): the header the server names must carry its secret, every refusal is the same 401. Past it the call goes
 * through the same guards and handlers as a public one; it runs as a "connector" (no person, no IAM evaluation, no
 * delegation) and is logged as `callerType: 'connector'`. The address-wide request count that precedes a public route
 * does not run before admission on a connector route: a caller that has not been admitted must not be able to use up the
 * allowance of an address it does not own (the address of a request can be chosen by its sender unless proxies are
 * configured). Admitted calls meet the per-endpoint guards in the handlers, and failed attempts are counted and limited
 * in the admission itself.
 */

import { isToolOutput, toMcpCallResult } from '@/lib/services/tools/toolOutput';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { IMcpServer, ITenant } from '@/lib/database';
import { getDatabase, runWithTenantScope } from '@/lib/database';
import { isServiceEnabled } from '@/lib/services/availability/serviceAvailability';
import { isTenantSuspended } from '@/enterprise/tenant-access';
import { getConfig } from '@/lib/core/config';
import { gatePublicRequestRate } from '../publicRpmGate';
import { createLogger } from '@/lib/core/logger';
import {
  executeMcpTool,
  isMcpToolInputError,
  isMcpUnknownToolError,
  isMcpUpstreamError,
  listMcpToolDescriptors,
  logMcpRequest,
  mcpRateLimitRetryAfter,
  mcpRequestSecretValues,
  preparePiiLogFor,
  reachesTokenOnlyServer,
  resolveExposure,
  resolveMcpInstructions,
  resolveSourceType,
  type McpRequestClientInfo,
} from '@/lib/services/mcp';
import {
  acquirePublicCallSlot,
  checkPublicAddressRate,
  checkPublicEndpointRate,
  clientAddressBucket,
  type PublicLimitDecision,
} from '@/lib/services/mcp/publicGuard';
import { fitPublicToolArguments } from '@/lib/services/mcp/publicArguments';
import { withCurrentKnowledgeFilters } from '@/lib/services/mcp/servedKnowledgeTools';
import {
  PUBLIC_SSE_PRINCIPAL,
  deliverSseResponse,
  getRemoteSseSessionFor,
} from '@/lib/services/mcp/sseSessionManager';
import { authz } from '@/lib/iam/routeAuthz';
import { USER_TOKEN_HEADER } from '@/lib/iam/delegationGate';
import { getAuthzClientIp, getClientIp } from '../fastify-utils';
import {
  admitConnectorRequest,
  sendConnectorRefusal,
  takeConnectorSecret,
  type ConnectorAdmission,
} from '../mcpConnectorAdmission';
import { isQuotaExceededError } from '@/lib/quota/serviceQuota';
import {
  hasJsonContentType,
  jsonRpcErrorBody as jsonRpcError,
  lookupMessageSession,
  mcpOriginGuard,
  readJsonRpcRequest,
  sendSessionNotFound,
  startMcpSseResponse,
} from '../mcpTransport';
import { MCP_PROTOCOL_VERSION, SERVER_VERSION, jsonRpcOk } from './mcp-shared';

const logger = createLogger('api:public-mcp');

const PUBLIC_SLUG_AUTHZ = authz.self(
  'unauthenticated by design: addressed by tenant id + random endpoint slug; the handler 404s unless the MCP server is active with accessMode public',
);

/**
 * The config of the three connector routes: the authorization declaration, and the marker the plugin-level `onRequest`
 * reads to tell them from the public slug routes (a marker on the route, not a guess from the URL).
 */
const CONNECTOR_AUTHZ = {
  ...authz.self(
    'authenticated by the per-server connector secret in the header the server names; addressed by tenant id + server id; every refusal is the same generic 401',
  ),
  mcpConnectorRoute: true as const,
};

/** True for a request that matched one of the connector routes. */
function isConnectorRoute(request: FastifyRequest): boolean {
  const config = request.routeOptions?.config as { mcpConnectorRoute?: unknown } | undefined;
  return config?.mcpConnectorRoute === true;
}

/** Caller-supplied text echoed back in an error is cut to this. */
const ECHOED_TEXT_MAX_CHARS = 100;
const USER_AGENT_MAX_CHARS = 256;
/** A caller turned away for load may retry after this long. */
const BUSY_RETRY_AFTER_SECONDS = 5;

/**
 * Resolve tenant + public server for a request. Returns null (→ 404) when the
 * tenant or slug is unknown, the server is disabled, or it is not public.
 */
async function resolvePublicServer(
  tenantId: string,
  endpointSlug: string,
): Promise<{ tenant: ITenant; server: IMcpServer } | null> {
  if (!tenantId || !endpointSlug || endpointSlug.length < 8) return null;
  const db = await getDatabase();
  const tenant = await db.findTenantById(tenantId).catch(() => null);
  if (!tenant?.dbName) return null;
  // A suspended tenant (hosted) answers like an unknown server: an unauthenticated caller learns nothing.
  if (isTenantSuspended(String(tenant._id))) return null;
  // A switched-off MCP service answers like an unknown server.
  if (!(await isServiceEnabled({ tenantId: String(tenant._id) }, 'mcp'))) return null;

  const server = await runWithTenantScope(tenant.dbName, (scoped) =>
    scoped.findMcpServerByEndpointSlug(endpointSlug));

  if (!server || server.status !== 'active') return null;
  // An agent's own server is used only inside that agent, never through a public endpoint.
  if (server.owner) return null;
  if (resolveExposure(server).accessMode !== 'public') return null;
  // A browser or a sandbox is served with a token only, whatever the stored settings say.
  if (await runWithTenantScope(tenant.dbName, (scoped) => reachesTokenOnlyServer(scoped, server))) return null;
  return { tenant, server };
}

/** Who is calling, for the request log: the address Fastify resolved and a bounded user agent. */
function clientInfoOf(request: FastifyRequest): McpRequestClientInfo {
  const userAgent = request.headers['user-agent'];
  return {
    ip: getClientIp(request),
    userAgent: typeof userAgent === 'string' ? userAgent.slice(0, USER_AGENT_MAX_CHARS) : undefined,
  };
}

/**
 * What the shared handlers need once the endpoint is resolved and the caller admitted: a public slug URL, or a connector
 * URL with its secret verified. The two differ only in who the call is logged as and which SSE principal a session is
 * bound to.
 */
interface GatewayAccess {
  tenant: ITenant;
  server: IMcpServer;
  /** The principal an SSE session is bound to: `public`, or the connector's (server and secret generation). */
  principal: string;
  callerType: 'public' | 'connector';
  /** A connector call's `_credential` in the request log: names and numbers, never a value. */
  credential?: Record<string, unknown>;
  /** What a connector presented, only to scrub an echo of it from the request log. */
  presentedSecrets?: string[];
}

type PublicToolOutcome =
  | { ok: true; result: unknown }
  /**
   * `inputError`: the call itself was wrong (unknown tool, bad argument); `message` is safe to show.
   * `unknownTool`: the input error is a tool name the server does not advertise.
   */
  | { ok: false; inputError: boolean; unknownTool: boolean; message: string; quotaExceeded?: boolean };

/**
 * What an anonymous caller is told about a failed call. The tool-input errors
 * carry messages written for any caller; for everything else — an upstream's
 * response body, a hostname, a subprocess's stderr, a database error — the
 * caller learns only that it failed, and with what status when the upstream
 * answered one.
 */
function describePublicFailure(error: unknown): { inputError: boolean; unknownTool: boolean; message: string } {
  if (isMcpToolInputError(error)) {
    return { inputError: true, unknownTool: isMcpUnknownToolError(error), message: error.message };
  }
  // An operator's rate limit: its message names no one and tells the caller how long to wait.
  if (mcpRateLimitRetryAfter(error) !== null && error instanceof Error) {
    return { inputError: true, unknownTool: false, message: error.message };
  }
  if (isMcpUpstreamError(error)) {
    return { inputError: false, unknownTool: false, message: `Upstream request failed (status ${error.status})` };
  }
  return { inputError: false, unknownTool: false, message: 'Tool execution failed' };
}

async function runPublicToolCall(
  access: GatewayAccess,
  toolName: string,
  args: Record<string, unknown>,
  transport: 'jsonrpc' | 'sse',
  sessionId: string | undefined,
  client: McpRequestClientInfo,
  /** The address quota limits count: this route runs outside the request-context wrapper. */
  authzClientIp?: string,
): Promise<PublicToolOutcome> {
  const { tenant, server } = access;
  // Public surface forwards no runtime headers, but the server's own static
  // upstream credential can still be echoed back — scrub it from the log. So is a
  // connector's own secret, which is never forwarded but must not survive in a row.
  const secretValues = [...mcpRequestSecretValues(server), ...(access.presentedSecrets ?? [])];
  // Anyone can call these endpoints, so what a call leaves in the log is
  // smaller than for a token caller, and says where it came from.
  const logOptions = { payloadLimitBytes: getConfig().mcp.public.logPayloadLimitBytes, client };
  // What a failure row logs: the fitted arguments once there are any (the call marks those), else these.
  let fittedArgs: Record<string, unknown> | undefined;
  preparePiiLogFor(server, toolName, args);
  try {
    // An anonymous caller's arguments are held to the tool's advertised schema.
    const inputSchema = listMcpToolDescriptors(server).find((tool) => tool.name === toolName)?.inputSchema;
    const fitted = fitPublicToolArguments(inputSchema, args, getConfig().mcp.public.maxArgumentChars);
    fittedArgs = fitted;
    const { result, latencyMs } = await runWithTenantScope(tenant.dbName, () =>
      executeMcpTool(server, toolName, fitted, undefined, undefined, { clientIp: authzClientIp }));
    void logMcpRequest(tenant.dbName, {
      tenantId: server.tenantId,
      projectId: server.projectId,
      serverId: String(server._id),
      serverKey: server.key,
      toolName,
      status: 'success',
      latencyMs,
      requestPayload: { tool: toolName, arguments: fitted, ...(access.credential ? { _credential: access.credential } : {}) },
      responsePayload: typeof result === 'object' && result !== null
        ? result as Record<string, unknown>
        : { value: result },
      callerType: access.callerType,
      transport,
      sourceType: resolveSourceType(server),
      sessionId,
    }, secretValues, logOptions);
    return { ok: true, result };
  } catch (error) {
    if (isQuotaExceededError(error)) {
      // A quota refusal is written for any caller and is not a fault of the tool: no failure row, tell the caller.
      return { ok: false, inputError: false, unknownTool: false, message: error.message, quotaExceeded: true };
    }
    const errorMessage = error instanceof Error ? error.message : 'Tool execution failed';
    const failure = describePublicFailure(error);
    // The log row holds the full detail; its id is what the caller can quote.
    const logId = await logMcpRequest(tenant.dbName, {
      tenantId: server.tenantId,
      projectId: server.projectId,
      serverId: String(server._id),
      serverKey: server.key,
      toolName,
      status: 'error',
      latencyMs: 0,
      requestPayload: { tool: toolName, arguments: fittedArgs ?? args, ...(access.credential ? { _credential: access.credential } : {}) },
      errorMessage,
      callerType: access.callerType,
      transport,
      sourceType: resolveSourceType(server),
      sessionId,
    }, secretValues, logOptions);
    return {
      ok: false,
      inputError: failure.inputError,
      unknownTool: failure.unknownTool,
      message: failure.inputError || !logId ? failure.message : `${failure.message} (ref: ${logId})`,
    };
  }
}

function sendRateLimited(reply: FastifyReply, decision: PublicLimitDecision) {
  return reply
    .code(429)
    .header('Retry-After', String(decision.retryAfterSeconds))
    .send({ error: 'Rate limit exceeded' });
}

async function handlePublicMessage(request: FastifyRequest, reply: FastifyReply) {
  const { tenantId, endpointSlug } = request.params as { tenantId: string; endpointSlug: string };

  const resolved = await resolvePublicServer(tenantId, endpointSlug);
  if (!resolved) {
    return reply.code(404).send({ error: 'Not found' });
  }
  return serveMessage(request, reply, { ...resolved, principal: PUBLIC_SSE_PRINCIPAL, callerType: 'public' });
}

/** The 400 of a request that asks a connector to act for a person: a connector acts for no one. */
function refuseUserToken(request: FastifyRequest, reply: FastifyReply): FastifyReply | undefined {
  if (request.headers[USER_TOKEN_HEADER] === undefined) return undefined;
  return reply.code(400).send({
    error: 'This endpoint does not act for users: remove the user token header',
    code: 'user_token_not_supported',
  });
}

/** What an admitted connector request is, for the shared handlers. */
function connectorAccessOf(admission: ConnectorAdmission, presented: string | undefined): GatewayAccess {
  return {
    tenant: admission.tenant,
    server: admission.server,
    principal: admission.principal,
    callerType: 'connector',
    credential: { channel: 'header', kind: 'server_secret', header: admission.headerName, generation: admission.generation },
    ...(presented ? { presentedSecrets: [presented] } : {}),
  };
}

async function handleConnectorMessage(request: FastifyRequest, reply: FastifyReply) {
  const admission = request.connectorAdmission;
  // The route's `onRequest` admits the request; without its result nothing runs.
  if (!admission) return sendConnectorRefusal(reply);
  // After authentication, so that it is no oracle for a caller without the secret.
  const refused = refuseUserToken(request, reply);
  if (refused) return refused;
  return serveMessage(request, reply, connectorAccessOf(admission, takeConnectorSecret(request)));
}

async function serveMessage(request: FastifyRequest, reply: FastifyReply, access: GatewayAccess) {
  const { server } = access;

  // Counted under the stored record's ids, not under the URL's path parameters.
  const rate = await checkPublicEndpointRate({ server, clientAddress: getClientIp(request) });
  if (!rate.allowed) return sendRateLimited(reply, rate);
  const planRefused = await gatePublicRequestRate(request, reply, { tenantId: server.tenantId, sourceType: 'mcp', sourceId: server.key });
  if (planRefused) return planRefused;

  // A message that names an SSE session is delivered into that stream — only
  // when the session was opened on this endpoint, by an anonymous caller.
  const binding = {
    tenantId: server.tenantId,
    projectId: server.projectId,
    serverKey: server.key,
    principal: access.principal,
  };
  const lookup = lookupMessageSession(request, binding);
  let isSse = lookup.kind === 'session';
  let sessionId = lookup.kind === 'session' ? lookup.sessionId : undefined;
  if (lookup.kind === 'unknown') {
    // The stream may be held by another node (Redis relay). It counts only when
    // its registered binding is this very endpoint and an anonymous caller; any
    // other id is answered like an unknown one.
    const claimed = (request.query as { sessionId?: unknown } | undefined)?.sessionId;
    if (typeof claimed !== 'string' || !(await getRemoteSseSessionFor(claimed, binding))) {
      return sendSessionNotFound(reply);
    }
    isSse = true;
    sessionId = claimed;
  }

  const exposure = resolveExposure(server);
  const requiredProtocol = isSse ? 'sse' : 'streamable-http';
  if (!exposure.protocols.includes(requiredProtocol)) {
    return reply.code(403).send({ error: `${requiredProtocol} access is disabled for this MCP server` });
  }

  const parsed = readJsonRpcRequest(request);
  if (!parsed.ok) {
    return reply.code(400).send(jsonRpcError(null, parsed.code, parsed.message));
  }
  const body = parsed.body;

  const { id = null, method } = body;
  if (typeof method !== 'string' || method === '') {
    return reply.code(400).send(jsonRpcError(id, -32600, 'Invalid Request: method is required'));
  }

  const respond = async (payload: Record<string, unknown>) => {
    if (isSse && sessionId) {
      try {
        await deliverSseResponse(sessionId, payload);
      } catch (error) {
        logger.error('Public MCP SSE relay publish failed', { sessionId, error });
        return reply.code(502).send(jsonRpcError((payload.id as string | number | null | undefined) ?? null, -32603, 'SSE relay unavailable'));
      }
      return reply.code(202).send();
    }
    return reply.code(200).send(payload);
  };

  if (method === 'initialize') {
    const instructions = resolveMcpInstructions(server);
    return respond(jsonRpcOk(id, {
      capabilities: { tools: { listChanged: false } },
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
    return respond(jsonRpcOk(id, {
      tools: listMcpToolDescriptors(await withCurrentKnowledgeFilters(access.tenant.dbName, server)),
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

    const releaseSlot = acquirePublicCallSlot(server.tenantId);
    if (!releaseSlot) {
      return reply
        .code(503)
        .header('Retry-After', String(BUSY_RETRY_AFTER_SECONDS))
        .send({ error: 'Too many tool calls are running for this endpoint; retry shortly' });
    }

    let outcome: PublicToolOutcome;
    try {
      outcome = await runPublicToolCall(
        access,
        toolName,
        args,
        isSse ? 'sse' : 'jsonrpc',
        sessionId,
        // The host's `_meta` is handed over raw; the log write bounds and scrubs it.
        { ...clientInfoOf(request), meta: body.params?._meta },
        getAuthzClientIp(request),
      );
    } finally {
      releaseSlot();
    }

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
    if (outcome.quotaExceeded) {
      // Over a quota: 429 on a plain call; on an SSE session the answer goes down the stream as a failed call.
      if (isSse) {
        return respond(jsonRpcOk(id, { content: [{ text: outcome.message, type: 'text' }], isError: true }));
      }
      return reply.code(429).send(jsonRpcError(id, -32000, outcome.message));
    }
    // An unknown tool is a malformed call. Anything else — a bad argument
    // included — is a failed call whose message the model reads and can act on.
    if (outcome.unknownTool) {
      return respond(jsonRpcError(id, -32602, outcome.message));
    }
    return respond(jsonRpcOk(id, {
      content: [{ text: outcome.message, type: 'text' }],
      isError: true,
    }));
  }

  return respond(jsonRpcError(id, -32601, `Method not found: ${method.slice(0, ECHOED_TEXT_MAX_CHARS)}`));
}

export const publicMcpApiPlugin: FastifyPluginAsync = async (app) => {
  const postOptions = { bodyLimit: getConfig().mcp.public.bodyLimitBytes, config: PUBLIC_SLUG_AUTHZ };

  // Before the body is read or the endpoint is looked up: turn away pages on
  // an origin that is not allowed, callers that are over their address-wide
  // rate, and POSTs that are not JSON. A connector route skips the address-wide
  // count: it runs before admission, so anyone could fill the bucket of an
  // address (the connector's) and turn the right-secret requests away.
  app.addHook('onRequest', async (request, reply) => {
    const refused = await mcpOriginGuard(request, reply);
    if (refused) return refused;
    if (!isConnectorRoute(request)) {
      const rate = checkPublicAddressRate(getClientIp(request));
      if (!rate.allowed) return sendRateLimited(reply, rate);
    }
    if (request.method === 'POST' && !hasJsonContentType(request)) {
      return reply.code(415).send({ error: 'Content-Type must be application/json' });
    }
    return undefined;
  });

  app.post('/public/mcp/:tenantId/:endpointSlug/message', postOptions, async (request, reply) => {
    try {
      return await handlePublicMessage(request, reply);
    } catch (error) {
      logger.error('Public MCP message error', { error });
      return reply.code(500).send(jsonRpcError(null, -32603, 'Internal error'));
    }
  });

  // Streamable HTTP transport: accept JSON-RPC POSTs on the advertised `/sse`
  // URL so streamable-HTTP-first MCP clients connect without a failed attempt +
  // SSE fallback (mirrors the client gateway).
  app.post('/public/mcp/:tenantId/:endpointSlug/sse', postOptions, async (request, reply) => {
    try {
      return await handlePublicMessage(request, reply);
    } catch (error) {
      logger.error('Public MCP streamable-http error', { error });
      return reply.code(500).send(jsonRpcError(null, -32603, 'Internal error'));
    }
  });

  // `exposeHeadRoute: false`: a HEAD request must not open a stream (and so a
  // session) it would never read.
  app.get('/public/mcp/:tenantId/:endpointSlug/sse', { exposeHeadRoute: false, config: PUBLIC_SLUG_AUTHZ }, async (request, reply) => {
    try {
      const { tenantId, endpointSlug } = request.params as { tenantId: string; endpointSlug: string };
      const resolved = await resolvePublicServer(tenantId, endpointSlug);
      if (!resolved) {
        return reply.code(404).send({ error: 'Not found' });
      }
      return await openSse(request, reply, { ...resolved, principal: PUBLIC_SSE_PRINCIPAL, callerType: 'public' }, {
        messagePath: `/api/public/mcp/${encodeURIComponent(tenantId)}/${encodeURIComponent(endpointSlug)}/message`,
      });
    } catch (error) {
      logger.error('Public MCP SSE error', { error });
      return reply.code(500).send({ error: 'Internal error' });
    }
  });

  // ── Connector URLs: the server's own header secret instead of an API token ────────────────────────────────────
  // The `onRequest` of each route admits the request (or answers 401 / 429 / 503) before the body is read.
  const connectorPostOptions = { bodyLimit: getConfig().mcp.public.bodyLimitBytes, config: CONNECTOR_AUTHZ, onRequest: admitConnectorRequest };

  app.post('/public/mcp/connect/:tenantId/:serverId/message', connectorPostOptions, async (request, reply) => {
    try {
      return await handleConnectorMessage(request, reply);
    } catch (error) {
      logger.error('Connector MCP message error', { error });
      return reply.code(500).send(jsonRpcError(null, -32603, 'Internal error'));
    }
  });

  // Streamable HTTP on the advertised `/sse` URL, as on the public and client routes.
  app.post('/public/mcp/connect/:tenantId/:serverId/sse', connectorPostOptions, async (request, reply) => {
    try {
      return await handleConnectorMessage(request, reply);
    } catch (error) {
      logger.error('Connector MCP streamable-http error', { error });
      return reply.code(500).send(jsonRpcError(null, -32603, 'Internal error'));
    }
  });

  app.get('/public/mcp/connect/:tenantId/:serverId/sse', {
    exposeHeadRoute: false,
    config: CONNECTOR_AUTHZ,
    onRequest: admitConnectorRequest,
  }, async (request, reply) => {
    try {
      const admission = request.connectorAdmission;
      if (!admission) return sendConnectorRefusal(reply);
      const refused = refuseUserToken(request, reply);
      if (refused) return refused;
      // The stream carries no request body to scrub; the value is dropped, not kept.
      takeConnectorSecret(request);
      return await openSse(request, reply, connectorAccessOf(admission, undefined), {
        messagePath: `/api/public/mcp/connect/${encodeURIComponent(String(admission.tenant._id))}/${encodeURIComponent(String(admission.server._id))}/message`,
      });
    } catch (error) {
      logger.error('Connector MCP SSE error', { error });
      return reply.code(500).send({ error: 'Internal error' });
    }
  });
};

/** Opens the SSE stream of a resolved endpoint, bound to the principal of `access`. */
async function openSse(
  request: FastifyRequest,
  reply: FastifyReply,
  access: GatewayAccess,
  stream: { messagePath: string },
) {
  const { tenant, server } = access;
  if (!resolveExposure(server).protocols.includes('sse')) {
    return reply.code(403).send({ error: 'SSE access is disabled for this MCP server' });
  }

  const clientAddress = getClientIp(request);
  const rate = await checkPublicEndpointRate({ server, clientAddress });
  if (!rate.allowed) return sendRateLimited(reply, rate);
  const planRefused = await gatePublicRequestRate(request, reply, { tenantId: server.tenantId, sourceType: 'mcp', sourceId: server.key });
  if (planRefused) return planRefused;

  return startMcpSseResponse(request, reply, {
    messagePath: stream.messagePath,
    session: {
      clientIp: clientAddressBucket(clientAddress),
      principal: access.principal,
      projectId: server.projectId,
      serverKey: server.key,
      tenantDbName: tenant.dbName,
      tenantId: server.tenantId,
      tokenId: undefined,
    },
    logFields: { serverKey: server.key, ip: clientAddress },
  });
}
