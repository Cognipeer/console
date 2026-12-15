import { randomUUID } from 'node:crypto';
import type {
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
} from 'fastify';
import { isApplicationReady } from '@/server/bootstrap';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { LicenseManager } from '@/lib/license/license-manager';
import { isTenantModuleLicensed } from '@/lib/license/tenantLicense';
import { checkEnterpriseApiAccess, getEnterpriseModuleForPath } from '@/lib/license/enterprise-access';
import { TokenManager, type JWTPayload } from '@/lib/license/token-manager';
import { criticalFireAndForget } from '@/lib/core/asyncTask';
import { isTenantSuspended, TENANT_SUSPENDED_STATUS, tenantSuspendedBody } from '@/enterprise/tenant-access';
import { getRequiredPermissionLevel } from '@/lib/security/rbac';
import { serviceForRequest } from '@/lib/iam/routeAuthz';
import { assertRouteDeclared, recordRegisteredRoute } from '@/lib/iam/routeRegistry';
import { isStrictRouteRegistration } from '@/lib/iam/routeDeclarationRules';
import { CombinedCredentialError, splitCombinedAuthorization } from '@/lib/iam/combinedCredential';
import { USER_TOKEN_HEADER } from '@/lib/iam/delegationGate';
import { canonicalizeRequestPathname } from '@/lib/security/requestPath';
import { recordAuditLog } from '@/lib/services/audit';
import { anthropicErrorBody } from '@/lib/services/models/anthropicWire';
import { apiErrorHandler } from './apiErrorHandler';
import { applyCorsHeaders } from './cors';
import { refuseCrossSiteCookieRequest } from './crossSiteGuard';
import { admitMcpHeaderCredential, mcpHeaderAuditMetadata } from './mcpHeaderCredential';
import { getAuthzClientIp, getClientIp, rejectInactiveSessionAccount } from './fastify-utils';
import { checkPlatformIpLimit, isPlatformIpLimitedPath, platformIpLimitBody } from './platformIpLimit';
import { authApiPlugin } from './plugins/auth';
import { clientA2aApiPlugin } from './plugins/client-a2a';
import { clientAgentsApiPlugin } from './plugins/client-agents';
import { clientAgentRunsApiPlugin } from './plugins/client-agent-runs';
import { agentTriggersApiPlugin } from './plugins/agent-triggers';
import { clientAgentSessionsApiPlugin } from './plugins/client-agent-sessions';
import { agentSessionFilesApiPlugin } from './plugins/agent-session-files';
import { clientWebhooksApiPlugin } from './plugins/client-webhooks';
import { clientAnalyticsApiPlugin } from './plugins/client-analytics';
import { clientAuditApiPlugin } from './plugins/client-audit';
import { clientMonitoringApiPlugin } from './plugins/client-monitoring';
import { clientProvidersApiPlugin } from './plugins/client-providers';
import { clientModelsApiPlugin } from './plugins/client-models';
import { clientLicenseApiPlugin } from './plugins/client-license';
import { clientProjectsApiPlugin } from './plugins/client-projects';
import { clientMembersApiPlugin } from './plugins/client-members';
import { clientUsersApiPlugin } from './plugins/client-users';
import { clientBatchesApiPlugin } from './plugins/client-batches';
import { clientModerationsApiPlugin } from './plugins/client-moderations';
import { clientDecisionsApiPlugin } from './plugins/client-decisions';
import { clientSpendApiPlugin } from './plugins/client-spend';
import { clientConfigApiPlugin } from './plugins/client-config';
import { clientFilesApiPlugin } from './plugins/client-files';
import { clientGuardrailsApiPlugin } from './plugins/client-guardrails';
import { clientAudioOcrApiPlugin } from './plugins/client-audio-ocr';
import { clientInferenceApiPlugin } from './plugins/client-inference';
import { clientMemoryApiPlugin } from './plugins/client-memory';
import { clientAutomationsApiPlugin } from './plugins/client-automations';
import { clientMcpApiPlugin } from './plugins/client-mcp';
import { clientMcpConsoleApiPlugin } from './plugins/client-mcp-console';
import { publicA2aApiPlugin } from './plugins/public-a2a';
import { publicIdentityApiPlugin } from './plugins/public-identity';
import { publicOAuthApiPlugin } from './plugins/public-oauth';
import { workloadBearerChallenge } from '@/lib/iam/workloadAuthorizationServer';
import { tenantQualifiedPathOf } from '../tenantQualifiedUrl';
import { publicHooksApiPlugin } from './plugins/public-hooks';
import { publicMcpApiPlugin } from './plugins/public-mcp';
import { clientPiiApiPlugin } from './plugins/client-pii';
import { clientEvaluationsApiPlugin } from './plugins/client-evaluations';
import { clientPromptsApiPlugin } from './plugins/client-prompts';
import { clientRagApiPlugin } from './plugins/client-rag';
import { clientRerankerApiPlugin } from './plugins/client-reranker';
import { clientTracingApiPlugin } from './plugins/client-tracing';
import { clientVectorApiPlugin } from './plugins/client-vector';
import { clientWebSearchApiPlugin } from './plugins/client-websearch';
import { clientBrowserApiPlugin } from './plugins/client-browser';
import { auditApiPlugin } from './plugins/audit';
import { retentionApiPlugin } from './plugins/retention';
import { webhooksApiPlugin } from './plugins/webhooks';
import { automationsApiPlugin } from './plugins/automations';
import { browserApiPlugin } from './plugins/browser';
import { crawlerApiPlugin } from './plugins/crawler';
import { clientCrawlerApiPlugin } from './plugins/client-crawler';
import { clientOcrJobsApiPlugin } from './plugins/client-ocr-jobs';
import { ocrJobsApiPlugin } from './plugins/ocr-jobs';
import { agentsApiPlugin } from './plugins/agents';
import { agentTemplatesApiPlugin } from './plugins/agent-templates';
import { alertsApiPlugin } from './plugins/alerts';
import { configApiPlugin } from './plugins/config';
import { modelPriceCatalogApiPlugin } from './plugins/model-price-catalog';
import { snapshotsApiPlugin } from './plugins/snapshots';
import { datasetImportApiPlugin } from './plugins/dataset-import';
import { dashboardApiPlugin } from './plugins/dashboard';
import { filesApiPlugin } from './plugins/files';
import { guardrailsApiPlugin } from './plugins/guardrails';
import { evaluationsApiPlugin } from './plugins/evaluations';
import { redTeamApiPlugin } from './plugins/redteam';
import { clientRedTeamApiPlugin } from './plugins/client-redteam';
import { analysisApiPlugin } from './plugins/analysis';
import { piiApiPlugin } from './plugins/pii';
import { healthApiPlugin } from './plugins/health';
import { inferenceMonitoringApiPlugin } from './plugins/inference-monitoring';
import { licenseApiPlugin } from './plugins/license';
import { diagnosticsApiPlugin } from './plugins/diagnostics';
import { usageApiPlugin } from './plugins/usage';
import { mcpApiPlugin } from './plugins/mcp';
import { mcpOAuthApiPlugin } from './plugins/mcp-oauth';
import { oauthAppsApiPlugin } from './plugins/oauth-apps';
import { memoryApiPlugin } from './plugins/memory';
import { metricsApiPlugin } from './plugins/metrics';
import { modelsApiPlugin } from './plugins/models';
import { groupsApiPlugin } from './plugins/groups';
import { iamApiPlugin } from './plugins/iam';
import { promptsApiPlugin } from './plugins/prompts';
import { skillsApiPlugin } from './plugins/skills';
import { providersApiPlugin } from './plugins/providers';
import { projectsApiPlugin } from './plugins/projects';
import { resourcesApiPlugin } from './plugins/resources';
import { quotaApiPlugin } from './plugins/quota';
import { ragApiPlugin } from './plugins/rag';
import { ragAccessApiPlugin } from './plugins/rag-access';
import { ragTablesApiPlugin } from './plugins/rag-tables';
import { rerankerApiPlugin } from './plugins/reranker';
import { specsApiPlugin } from './plugins/specs';
import { supportApiPlugin } from './plugins/support';
import { tokensApiPlugin } from './plugins/tokens';
import { toolsApiPlugin } from './plugins/tools';
import { tracingApiPlugin } from './plugins/tracing';
import { usersApiPlugin } from './plugins/users';
import { vectorApiPlugin } from './plugins/vector';
import { websearchApiPlugin } from './plugins/websearch';
import {
  registerEnterpriseApiPlugins,
  enterprisePublicApiPaths,
  enterprisePublicApiPrefixes,
} from '@/enterprise/registry';

const routeDeclarationLogger = createLogger('api:routes');

const PUBLIC_API_PATHS = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/forgot-password',
  '/api/auth/reset-password',
  '/api/health/live',
  '/api/health/ready',
  // Where an MCP sign-in started at a portal ends: a fixed page with the outcome only.
  '/api/mcp/oauth/done',
  // Enterprise overlay contributes its own public paths (e.g. the device-center
  // installer.sh). Empty in the community edition.
  ...enterprisePublicApiPaths,
];

/**
 * Anything under here is downloadable without session auth. The enterprise
 * overlay contributes its prefixes (e.g. the GPU agent bundle tarball, which
 * contains no tenant secrets — pairing requires a fleet token). Empty in the
 * community edition.
 */
const PUBLIC_API_PREFIXES = [
  // MCP servers exposed with accessMode 'public' (unguessable slug URLs; the
  // handler re-checks the access mode on every request).
  '/api/public/mcp/',
  // Agents exposed over A2A with accessMode 'public' (same slug-URL model).
  '/api/public/a2a/',
  // Incoming trigger webhooks (random hook id; every delivery proves the trigger secret).
  '/api/public/hooks/',
  // Public signing keys of each workspace's Console identity issuer (public data only).
  '/api/public/identity/',
  // Each workspace's authorization server for workload authorization grants (the grant is the credential).
  '/api/public/oauth/',
  ...enterprisePublicApiPrefixes,
];

const CLIENT_API_PREFIXES = ['/api/client/', '/api/metrics', '/api/internal/gpu-pool/'];

/**
 * Exact paths whose Console session is read when the request carries one, and not required when it does not (an
 * invalid one is dropped, not refused). The handler authenticates the request itself (`authz.self`): the OAuth
 * callback needs the session for a sign-in started in the Console (Settings, MCP Hub, a person's own connections;
 * its absence is answered with a redirect to the page the sign-in came from), and only the browser binding cookie for
 * one started at a portal, where the person may have no Console session on this host.
 */
const OPTIONAL_SESSION_API_PATHS: ReadonlySet<string> = new Set(['/api/oauth/callback']);

/**
 * Endpoints under these prefixes manage their own auth (Bearer agent tokens)
 * and must bypass the cookie-session check below. Each handler MUST call into
 * `authenticateAgent` itself; the global hook only short-circuits.
 */
// `/api/gpu/agent/` is the pre-rename address of the Device Center agents; machines that run an agent still use it.
const SELF_AUTH_API_PREFIXES = ['/api/device-center/agent/', '/api/gpu/agent/', '/api/sandbox/agent/'];

/** Exported for the route-declaration CI guard. */
export function isSelfAuthApiPath(pathname: string): boolean {
  return SELF_AUTH_API_PREFIXES.some((path) => pathname.startsWith(path));
}

function getPathname(url: string | undefined): string {
  // The canonical form the router matches; the raw form lets /api/to%6Fls
  // skip the licence guard and audit mapping (see requestPath.ts).
  return canonicalizeRequestPathname(url);
}

/** Exported for the route-declaration CI guard: a `public` route must be covered by this. */
export function isPublicApiPath(pathname: string): boolean {
  if (PUBLIC_API_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`))) {
    return true;
  }
  return PUBLIC_API_PREFIXES.some((prefix) => pathname.startsWith(prefix));
}

/** Exported for the route-declaration CI guard. */
export function isClientApiPath(pathname: string): boolean {
  return CLIENT_API_PREFIXES.some((path) => pathname.startsWith(path));
}

function applySecurityHeaders(reply: { header: (name: string, value: string) => void }) {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
  reply.header('X-XSS-Protection', '1; mode=block');
  reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  reply.header('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
}

function buildSessionHeaders(payload: JWTPayload, requestId: string) {
  const tenantDbName =
    payload.tenantDbName
    || (payload.tenantSlug ? `tenant_${payload.tenantSlug}` : undefined);

  if (!tenantDbName) {
    return null;
  }

  const licenseExpired = payload.licenseExpiresAt
    ? Date.parse(payload.licenseExpiresAt) <= Date.now()
    : false;
  const effectiveLicenseType = licenseExpired ? 'FREE' : payload.licenseType;

  return {
    'x-features': JSON.stringify(LicenseManager.getFeaturesForLicense(effectiveLicenseType)),
    'x-license-type': effectiveLicenseType,
    'x-request-id': requestId,
    'x-tenant-db-name': tenantDbName,
    'x-tenant-id': payload.tenantId,
    'x-tenant-slug': payload.tenantSlug,
    'x-user-email': payload.email,
    'x-user-id': payload.userId,
    'x-user-role': payload.role,
  };
}

function unauthorized(
  reply: FastifyReply,
  body: Record<string, unknown>,
  status = 401,
) {
  return reply.code(status).send(body);
}

function getAuditOutcome(
  statusCode: number,
  upstreamForwarded = false,
  refusedByAuthorization = false,
): 'success' | 'failure' | 'denied' {
  // A refusal because authorization was unavailable (503) is still a refusal of
  // the caller by us, however it is worded to the client.
  if (refusedByAuthorization) return 'denied';
  // `denied` means *we* refused the caller. A 401 forwarded from a model
  // provider says our credentials for that provider are wrong, which is an
  // operational failure, not an authorization event.
  if (!upstreamForwarded && (statusCode === 401 || statusCode === 403)) return 'denied';
  if (statusCode >= 400) return 'failure';
  return 'success';
}

function shouldAuditRequest(request: FastifyRequest, statusCode: number): boolean {
  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    return true;
  }
  // A request the engine could not decide is audited whatever its method: the
  // decision id in the response must lead somewhere. So is a call that tried to act for a person and was not let in.
  return statusCode === 401 || statusCode === 403
    || request.iamDenial?.code === 'authorization_unavailable'
    || request.iamDenial?.code === 'delegation_refused';
}

function getHeaderString(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

/**
 * Names the decision of a refusal on its 403 (or the 503 of an unavailable
 * authorization), whatever the error dialect or the layer (route gate or
 * handler check) that refused (the onSend hook of fastifyApiPlugin); exported
 * for the gate tests.
 */
export function stampDecisionHeader(request: FastifyRequest, reply: FastifyReply): void {
  const decisionId = request.iamDenial?.decisionId ?? request.iamDecisionId;
  if (!decisionId) return;
  // A refusal to act for a person is a 401, a 403 or a 503 and always names its decision.
  if (reply.statusCode === 403
    || (reply.statusCode === 503 && request.iamDenial?.code === 'authorization_unavailable')
    || (request.iamDenial?.code === 'delegation_refused' && [401, 403, 503].includes(reply.statusCode))) {
    reply.header('X-Decision-Id', decisionId);
  }
}

/**
 * A 401 on a workspace-qualified client API URL (`/api/t/<tenantId>/client/v1/...`) tells an OAuth client where to get
 * a token (RFC 6750 3, RFC 9728 5.1): the URL's protected resource metadata names the workspace's authorization server
 * for workload authorization grants. Other URLs carry no workspace, so they are left as they are.
 */
export function stampWorkloadChallenge(request: FastifyRequest, reply: FastifyReply): void {
  if (reply.statusCode !== 401 || reply.hasHeader('www-authenticate')) return;
  const originalPath = tenantQualifiedPathOf(request.raw);
  if (!originalPath) return;
  const challenge = workloadBearerChallenge(originalPath, request.headers.authorization ? 'invalid_token' : undefined);
  if (challenge) reply.header('WWW-Authenticate', challenge);
}

/** The API audit trail writer (the onResponse hook of fastifyApiPlugin); exported for the gate tests. */
export function enqueueAuditLog(request: FastifyRequest, reply: FastifyReply): void {
  const pathname = getPathname(request.raw.url);
  // The service the request was admitted on (a route open to several services
  // names the one that let it in), else the matched route's: an explicit
  // `config.authz` service declaration, else the path map.
  const denial = request.iamDenial;
  // A refusal of the engine is always audited, also when no service is involved
  // (an undeclared route): it is a security event of the authorization engine.
  const service = request.iamGateService
    ?? serviceForRequest(request.routeOptions?.config, pathname)
    ?? (denial ? 'iam' : null);
  if (!service || pathname.startsWith('/api/audit')) {
    return;
  }

  const statusCode = reply.statusCode;
  if (!shouldAuditRequest(request, statusCode)) {
    return;
  }
  // Read-only POSTs (compute only) are not administrative events; refusals still are.
  if (request.routeOptions?.config?.skipAuditOnSuccess === true && statusCode < 400) {
    return;
  }

  const sessionHeaders = request.apiContextHeaders;
  const apiToken = request.apiTokenContext;
  const tenantDbName = apiToken?.tenantDbName ?? sessionHeaders?.['x-tenant-db-name'];
  const tenantId = apiToken?.tenantId ?? sessionHeaders?.['x-tenant-id'];
  if (!tenantDbName || !tenantId) {
    return;
  }

  // A call that acts for a person is attributed to that person (the subject) and to the application token (the actor);
  // a call that tried to and was refused is attributed to the application token alone, never to the account it belongs to.
  const delegation = apiToken?.delegation;
  const refusedDelegation = delegation?.state === 'refused';
  const actorUser = refusedDelegation ? null : (request.rbacUser ?? apiToken?.user ?? null);
  const method = request.method.toUpperCase();
  const action = denial?.code === 'route_not_declared' ? 'security' : getRequiredPermissionLevel(method, service);
  const apiTokenId = apiToken?.tokenRecord?._id
    ? String(apiToken.tokenRecord._id)
    : undefined;
  // `via` in the metadata the row already has: the person is the subject (actorUserId), the application token the actor
  // (apiTokenId), and the issuer who vouched for the person says how the call came to act for them.
  const delegatedIssuer = delegation?.issuer;
  const metadata: Record<string, unknown> = {
    ...mcpHeaderAuditMetadata(request),
    ...(delegatedIssuer ? { via: { kind: 'delegated', issuer: delegatedIssuer } } : {}),
    // An agent of a trusted platform made the call with a workload access token: which agent, of which platform.
    ...(apiToken?.workload
      ? {
          workload: {
            issuer: apiToken.workload.issuer,
            subject: apiToken.workload.subject,
            ...(apiToken.workload.nickname ? { nickname: apiToken.workload.nickname } : {}),
          },
        }
      : {}),
    ...(delegation?.state === 'refused' && delegation.subject ? { delegationSubject: delegation.subject } : {}),
    ...(denial
      ? {
          iamEnforce: true,
          code: denial.code,
          ...(denial.decisionId ? { decisionId: denial.decisionId } : {}),
          ...(denial.service ? { deniedService: denial.service } : {}),
          ...(denial.required ? { required: denial.required } : {}),
          ...(denial.action ? { action: denial.action } : {}),
          ...(denial.projectId ? { contextProjectId: denial.projectId } : {}),
          // The address the policy engine evaluated (the one a replay must use), not the audit IP.
          ...(denial.ip ? { contextIp: denial.ip } : {}),
          ...(denial.reasons?.length ? { reasons: denial.reasons } : {}),
          ...(denial.policyIds?.length ? { policyIds: denial.policyIds } : {}),
        }
      : {}),
  };

  criticalFireAndForget('api-audit-log', () => recordAuditLog(
    { tenantDbName, tenantId },
    {
      action,
      actorEmail: actorUser?.email ?? sessionHeaders?.['x-user-email'],
      actorRole: actorUser?.role ?? sessionHeaders?.['x-user-role'],
      actorType: apiToken ? 'api_token' : 'user',
      actorUserId: actorUser?._id
        ? String(actorUser._id)
        : refusedDelegation ? undefined : (apiToken?.tokenRecord.userId ?? sessionHeaders?.['x-user-id']),
      apiTokenId,
      event: `${method} ${pathname}`,
      ipAddress: getClientIp(request),
      method,
      outcome: getAuditOutcome(statusCode, request.upstreamStatusForwarded, denial?.code === 'authorization_unavailable' && statusCode === 503),
      path: pathname,
      projectId: apiToken?.projectId,
      requestId: request.apiRequestId,
      service,
      statusCode,
      userAgent: getHeaderString(request, 'user-agent'),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    },
  ));
}

export const fastifyApiPlugin: FastifyPluginAsync = async (app) => {
  // Encapsulated to /api: a plugin that sets its own handler keeps it.
  app.setErrorHandler(apiErrorHandler);

  // Remember how every route is authorized (diagnostics for the authorization
  // settings: "does any route lack a declaration?").
  const reportedUndeclared = new Set<string>();
  app.addHook('onRoute', (route) => {
    recordRegisteredRoute(route.method, route.url, route.config);
    // Fail closed while registering: under test (and AUTHZ_STRICT_REGISTRATION=1) a route nothing declares
    // stops the app from building; in production it is logged once and the request-time gate keeps refusing it.
    assertRouteDeclared(route, {
      strict: isStrictRouteRegistration(),
      // Fastify adds a HEAD twin of every GET: one log line per route pattern, not per method.
      report: (message, { url }) => {
        if (reportedUndeclared.has(url)) return;
        reportedUndeclared.add(url);
        routeDeclarationLogger.error(message);
      },
      isExempt: (path) => isPublicApiPath(path) || isSelfAuthApiPath(path),
    });
  });

  app.addHook('onRequest', async (request, reply) => {
    const pathname = getPathname(request.raw.url);
    const requestId =
      (typeof request.headers['x-request-id'] === 'string' && request.headers['x-request-id'])
      || randomUUID();

    request.apiRequestId = requestId;
    request.apiContextHeaders = { 'x-request-id': requestId };

    reply.header('x-request-id', requestId);
    applySecurityHeaders(reply);

    // The server now starts listening before `bootstrapApplication()`
    // finishes (see app.ts) so every other route here would otherwise run
    // against a cache/queue/cluster provider — or tenant reconciliation —
    // that hasn't initialized yet. `/health/*` is exempt: `/health/live` is
    // a pure liveness check and `/health/ready` reports this same flag
    // itself, so both need to keep responding during the boot window.
    if (!pathname.startsWith('/api/health/') && !isApplicationReady()) {
      return reply.code(503).send({
        error: 'ServiceUnavailable',
        message: 'Server is still starting up. Retry shortly.',
        code: 'server_starting',
      });
    }

    const clientApiRequest = isClientApiPath(pathname);
    if (clientApiRequest) {
      const corsApplied = applyCorsHeaders(request, reply);
      if (request.method === 'OPTIONS' && corsApplied) {
        reply.code(204).send();
        return reply;
      }
    }

    // The platform's per-address limit (off by default), before any token is read.
    if (isPlatformIpLimitedPath(pathname)) {
      const decision = await checkPlatformIpLimit(getAuthzClientIp(request));
      if (!decision.allowed) {
        reply.header('Retry-After', String(decision.retryAfterSeconds));
        return reply.code(429).send(platformIpLimitBody());
      }
    }

    if (isPublicApiPath(pathname)) {
      return;
    }

    if (isSelfAuthApiPath(pathname)) {
      // gpu-agent (and similar machine-to-machine endpoints) verify their own
      // bearer tokens. Skip the cookie-session check; the handler is on the hook.
      return;
    }

    if (clientApiRequest) {
      // The MCP protocol routes accept the API token in a custom header the server names: the token is moved into
      // `Authorization` here, once, so every later step reads the one credential it already knows (and the route's
      // gate checks the server's setting). Any other route, and any request that carries `Authorization`, is untouched.
      admitMcpHeaderCredential(request);
      // `Authorization: Bearer <api token>~<user token>`: the one header an SDK lets its caller set, carrying both the
      // application token and the statement about the person. Split it here, once, into the two headers every later
      // step already reads, so nothing downstream knows the combined form exists.
      try {
        const combined = splitCombinedAuthorization(request.headers.authorization);
        if (combined) {
          if (request.headers[USER_TOKEN_HEADER] !== undefined) {
            throw new CombinedCredentialError('Send the user token either inside Authorization or in X-Cognipeer-User-Token, not both');
          }
          request.headers.authorization = `Bearer ${combined.apiToken}`;
          request.headers[USER_TOKEN_HEADER] = combined.userToken;
        }
      } catch (error) {
        if (error instanceof CombinedCredentialError) {
          return reply.code(error.status).send({ error: error.message, code: error.code });
        }
        throw error;
      }
      const authHeader = request.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        const message = 'Missing or invalid Authorization header. Use: Bearer <token>';
        // The Messages route speaks Anthropic's envelope; an SDK handed the
        // generic body reports "401 (no body)" instead of this message.
        if (pathname === '/api/client/v1/messages') {
          return unauthorized(reply, anthropicErrorBody(message, 'authentication_error'));
        }
        return unauthorized(reply, { error: 'Unauthorized', message, code: 'unauthenticated' });
      }
      return;
    }

    const optionalSession = OPTIONAL_SESSION_API_PATHS.has(pathname);
    const token = request.cookies.token;
    if (!token) {
      if (optionalSession) return;
      return unauthorized(reply, {
        error: 'Unauthorized',
        message: 'Authentication required',
        code: 'unauthenticated',
      });
    }

    // A state-changing request that only the session cookie vouches for has to come from the console itself
    // (CSRF; public, self-authenticated and client API routes returned above and never get here).
    const crossSite = refuseCrossSiteCookieRequest(request, reply);
    if (crossSite) return crossSite;

    const payload = await TokenManager.verifyToken(token);
    if (!payload) {
      reply.clearCookie('token', { path: '/' });
      if (optionalSession) return;
      return unauthorized(reply, {
        error: 'Unauthorized',
        message: 'Invalid or expired token',
        code: 'session_expired',
      });
    }

    const sessionHeaders = buildSessionHeaders(payload, requestId);
    if (!sessionHeaders) {
      return unauthorized(reply, {
        error: 'Unauthorized',
        message: 'Tenant context is missing',
        code: 'tenant_context_missing',
      });
    }

    request.apiSession = payload;
    request.apiContextHeaders = sessionHeaders;

    // A suspended tenant (hosted: the vendor switched it off) answers every console call with 403; logging out still
    // works, so the browser can drop the session.
    if (isTenantSuspended(payload.tenantId) && pathname !== '/api/auth/logout') {
      return reply.code(TENANT_SUSPENDED_STATUS).send(tenantSuspendedBody());
    }

    // Stateless JWTs outlive the account: re-check the user row (briefly
    // cached) before ANY cookie-authenticated route runs, so disabling or
    // deleting a user takes effect even on paths with no RBAC service.
    if (await rejectInactiveSessionAccount(reply, {
      tenantDbName: sessionHeaders['x-tenant-db-name'],
      tenantId: payload.tenantId,
      userId: payload.userId,
      issuedAt: payload.iat,
    })) {
      return reply;
    }

    // ── Package module guard (runtime gate, layer 2) ───────────────────────
    // No-op in the community edition (the module routes don't exist). In the
    // enterprise edition this turns a tenant whose license package leaves the
    // module out into a clean 402.
    //
    // The package is re-resolved from the tenant's CURRENT license (via a
    // short-lived cache), never taken from the session JWT: the JWT can be
    // days old, and a package change must apply to every already-logged-in
    // user of the tenant, not just the acting admin whose cookie gets re-issued.
    const packageModule = getEnterpriseModuleForPath(pathname);
    if (packageModule) {
      const enterpriseDenial = checkEnterpriseApiAccess(
        pathname,
        await isTenantModuleLicensed(payload.tenantId, packageModule),
        getConfig().deployment.isOnPrem,
      );
      if (enterpriseDenial) {
        return reply.code(enterpriseDenial.status).send(enterpriseDenial.body);
      }
    }
  });

  app.addHook('onSend', async (request, reply, payload) => {
    stampDecisionHeader(request, reply);
    stampWorkloadChallenge(request, reply);
    return payload;
  });

  app.addHook('onResponse', async (request, reply) => {
    enqueueAuditLog(request, reply);
  });

  await app.register(agentsApiPlugin);
  await app.register(agentTemplatesApiPlugin);
  await app.register(alertsApiPlugin);
  await app.register(auditApiPlugin);
  await app.register(retentionApiPlugin);
  await app.register(authApiPlugin);
  await app.register(clientA2aApiPlugin);
  await app.register(clientAgentsApiPlugin);
  await app.register(clientAgentRunsApiPlugin);
  await app.register(agentTriggersApiPlugin);
  await app.register(clientWebhooksApiPlugin);
  await app.register(clientAgentSessionsApiPlugin);
  await app.register(agentSessionFilesApiPlugin);
  await app.register(clientAnalyticsApiPlugin);
  await app.register(clientAuditApiPlugin);
  await app.register(clientMonitoringApiPlugin);
  await app.register(clientProvidersApiPlugin);
  await app.register(clientModelsApiPlugin);
  await app.register(clientLicenseApiPlugin);
  await app.register(clientProjectsApiPlugin);
  await app.register(clientMembersApiPlugin);
  await app.register(clientUsersApiPlugin);
  await app.register(clientBatchesApiPlugin);
  await app.register(clientModerationsApiPlugin);
  await app.register(clientDecisionsApiPlugin);
  await app.register(clientSpendApiPlugin);
  await app.register(clientAutomationsApiPlugin);
  await app.register(clientConfigApiPlugin);
  await app.register(clientFilesApiPlugin);
  await app.register(clientGuardrailsApiPlugin);
  await app.register(clientInferenceApiPlugin);
  await app.register(clientAudioOcrApiPlugin);
  await app.register(clientMemoryApiPlugin);
  // Built-in console MCP server must register before the dynamic user MCP
  // plugin so its static `/console/*` routes win over the parametric
  // `/:serverKey/*` routes.
  await app.register(clientMcpConsoleApiPlugin);
  await app.register(clientMcpApiPlugin);
  // Unauthenticated MCP endpoints for servers with accessMode 'public'
  // (slug-addressed; see PUBLIC_API_PREFIXES).
  await app.register(publicMcpApiPlugin);
  // Unauthenticated A2A endpoints for agents with accessMode 'public'.
  await app.register(publicA2aApiPlugin);
  // Public key sets of each workspace's Console identity issuer.
  await app.register(publicIdentityApiPlugin);
  // Workload authorization grants: each workspace's token endpoint and metadata (own form-body parser, encapsulated).
  await app.register(publicOAuthApiPlugin);
  // Incoming trigger webhooks: own body parsers and error handler (encapsulated, not fastify-plugin).
  await app.register(publicHooksApiPlugin);
  await app.register(clientPiiApiPlugin);
  await app.register(clientEvaluationsApiPlugin);
  await app.register(clientPromptsApiPlugin);
  await app.register(clientRagApiPlugin);
  await app.register(clientRerankerApiPlugin);
  // NOTE: the public client Tools API (`/api/client/v1/tools`) is retired —
  // Tools are an agent-module capability now, executed server-side through
  // agent tool bindings. The dashboard management API (`/api/tools`) stays.
  await app.register(clientTracingApiPlugin);
  await app.register(clientVectorApiPlugin);
  await app.register(clientWebSearchApiPlugin);
  await app.register(clientBrowserApiPlugin);
  await app.register(automationsApiPlugin);
  await app.register(browserApiPlugin);
  await app.register(crawlerApiPlugin);
  await app.register(clientCrawlerApiPlugin);
  await app.register(ocrJobsApiPlugin);
  await app.register(clientOcrJobsApiPlugin);
  await app.register(configApiPlugin);
  await app.register(modelPriceCatalogApiPlugin);
  await app.register(snapshotsApiPlugin);
  await app.register(datasetImportApiPlugin);
  await app.register(dashboardApiPlugin);
  await app.register(filesApiPlugin);
  await app.register(guardrailsApiPlugin);
  await app.register(evaluationsApiPlugin);
  await app.register(redTeamApiPlugin);
  await app.register(clientRedTeamApiPlugin);
  await app.register(analysisApiPlugin);
  await app.register(piiApiPlugin);
  await app.register(healthApiPlugin);
  await app.register(inferenceMonitoringApiPlugin);
  await app.register(licenseApiPlugin);
  await app.register(diagnosticsApiPlugin);
  await app.register(usageApiPlugin);
  await app.register(mcpApiPlugin);
  await app.register(mcpOAuthApiPlugin);
  await app.register(oauthAppsApiPlugin);
  await app.register(memoryApiPlugin);
  await app.register(metricsApiPlugin);
  await app.register(modelsApiPlugin);
  await app.register(promptsApiPlugin);
  await app.register(skillsApiPlugin);
  await app.register(providersApiPlugin);
  await app.register(projectsApiPlugin);
  await app.register(groupsApiPlugin);
  await app.register(iamApiPlugin);
  await app.register(resourcesApiPlugin);
  await app.register(quotaApiPlugin);
  await app.register(ragApiPlugin);
  await app.register(ragAccessApiPlugin);
  await app.register(ragTablesApiPlugin);
  await app.register(rerankerApiPlugin);
  await app.register(specsApiPlugin);
  await app.register(supportApiPlugin);
  await app.register(tokensApiPlugin);
  await app.register(toolsApiPlugin);
  await app.register(tracingApiPlugin);
  await app.register(usersApiPlugin);
  await app.register(vectorApiPlugin);
  await app.register(websearchApiPlugin);
  await app.register(webhooksApiPlugin);

  // ── Enterprise overlay seam ──────────────────────────────────────────────
  // Registers the enterprise Fastify plugins (device-center, sandbox runtime,
  // cluster admin, ...). No-op in the community edition (registry is empty).
  await registerEnterpriseApiPlugins(app);
};
