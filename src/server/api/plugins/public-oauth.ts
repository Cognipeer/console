/**
 * Each workspace's authorization server for workload authorization grants (lib/iam/workloadAuthorizationServer.ts):
 *
 *   POST /api/public/oauth/:tenantId/token                                       the token endpoint (RFC 7523 + WAG)
 *   GET  /api/public/oauth/:tenantId/.well-known/oauth-authorization-server     RFC 8414 metadata
 *   GET  /api/public/oauth/:tenantId/.well-known/openid-configuration           the same (discovery by path appending)
 *
 * The RFC 8414 path-insertion address (`/.well-known/oauth-authorization-server/api/public/oauth/<tenantId>`) and the
 * protected resource metadata of the client API (RFC 9728) are served at the root of the host (server/wellKnown.ts).
 *
 * No authentication: the grant is the credential. The token endpoint takes a form body (RFC 6749 3.2), answers with
 * `Cache-Control: no-store`, and refuses with an RFC 6749 5.2 error whose description says who must act (the
 * workspace administrator or the platform that signed the grant). Requests are rate limited per client address, and
 * per trust once the grant names an issuer a trust of the workspace names - so requests naming no trusted issuer cannot
 * use up the budget of the workspace's agents. An exchange that names a trusted issuer - issued or refused - is written
 * to the workspace's audit log (`token.workload.exchange`), with the issuer, the agent, the API token and the reason of
 * a refusal, never the grant or the token; refusals are written at most DENIED_AUDIT_LIMIT a minute per workspace.
 */

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { criticalFireAndForget } from '@/lib/core/asyncTask';
import { getDatabase } from '@/lib/database';
import { consoleIdentityTenantDbName, isConsoleIdentityError } from '@/lib/iam/consoleIdentity';
import { authz } from '@/lib/iam/routeAuthz';
import {
  WorkloadTokenError,
  exchangeWorkloadGrant,
  isWorkloadTenantId,
  parseTokenRequestBody,
  workloadAuthorizationServerMetadata,
  type WorkloadExchangeRecord,
} from '@/lib/iam/workloadAuthorizationServer';
import { WAG_SPEC_URL } from '@/lib/iam/workloadGrant';
import { recordAuditLog } from '@/lib/services/audit';
import { checkRateLimit } from '@/lib/services/auth/rateLimiter';
import { clientAddressBucket } from '@/lib/services/mcp/publicGuard';
import { getClientIp } from '../fastify-utils';

const logger = createLogger('api:public-oauth');

/** The audit event of every exchange. */
export const WORKLOAD_EXCHANGE_EVENT = 'token.workload.exchange';

const ADDRESS_LIMIT = { maxAttempts: 120, windowSeconds: 60 };
/** Per trust (API token), counted once the grant names its issuer, pins and agent. */
const TRUST_LIMIT = { maxAttempts: 1200, windowSeconds: 60 };
/** Refused exchanges written to a workspace's audit log, per minute (the rest are counted in the server log). */
const DENIED_AUDIT_LIMIT = { maxAttempts: 60, windowSeconds: 60 };
const METADATA_LIMIT = { maxAttempts: 120, windowSeconds: 60 };
const MAX_TOKEN_BODY_BYTES = 32 * 1024;
const METADATA_MAX_AGE_SECONDS = 300;

function limited(reply: FastifyReply, key: string, limit: { maxAttempts: number; windowSeconds: number }, oauthError: boolean): boolean {
  const decision = checkRateLimit(key, limit);
  if (decision.allowed) return false;
  void reply
    .code(429)
    .header('Retry-After', String(Math.max(1, decision.retryAfterSeconds)))
    .header('Cache-Control', 'no-store')
    .send(oauthError ? { error: 'temporarily_unavailable', error_description: 'Too many token requests. Try again later.' } : { error: 'Too many requests' });
  return true;
}

/** The workspace's database, or null when the id names no workspace. */
async function tenantDbNameOf(tenantId: string): Promise<string | null> {
  if (!isWorkloadTenantId(tenantId)) return null;
  try {
    return await consoleIdentityTenantDbName(tenantId);
  } catch (error) {
    if (isConsoleIdentityError(error) && error.code === 'unknown_workspace') return null;
    throw error;
  }
}

function sendMetadata(reply: FastifyReply, tenantId: string): FastifyReply {
  return reply
    .code(200)
    .header('Cache-Control', `public, max-age=${METADATA_MAX_AGE_SECONDS}`)
    .header('Access-Control-Allow-Origin', '*')
    .header('Content-Type', 'application/json; charset=utf-8')
    .send(workloadAuthorizationServerMetadata(tenantId));
}

function sendTokenError(reply: FastifyReply, error: WorkloadTokenError): FastifyReply {
  if (error.retryAfterSeconds !== undefined) reply.header('Retry-After', String(error.retryAfterSeconds));
  return reply
    .code(error.status)
    .header('Cache-Control', 'no-store')
    .header('Pragma', 'no-cache')
    .send({
      error: error.code,
      error_description: error.message,
      ...(error.code === 'invalid_grant' ? { error_uri: WAG_SPEC_URL } : {}),
    });
}

function auditExchange(
  request: FastifyRequest,
  context: { tenantId: string; tenantDbName: string },
  record: WorkloadExchangeRecord,
  outcome: { statusCode: number; error?: string },
): void {
  // A request that named no issuer this workspace trusts is noise (a scanner, a guess): it is not written to its log.
  if (!record.issuerTrusted) return;
  if (outcome.error && !checkRateLimit(`wag-denied-audit:${context.tenantId}`, DENIED_AUDIT_LIMIT).allowed) {
    logger.warn('Workload grant refusal not written to the audit log (too many this minute)', { tenantId: context.tenantId, error: outcome.error });
    return;
  }
  const userAgent = request.headers['user-agent'];
  criticalFireAndForget('workload-exchange-audit', () => recordAuditLog(context, {
    actorType: 'system',
    ...(record.tokenId ? { apiTokenId: record.tokenId } : {}),
    requestId: request.apiRequestId,
    service: 'tokens',
    action: 'auth',
    event: WORKLOAD_EXCHANGE_EVENT,
    method: request.method,
    path: `/api/public/oauth/${context.tenantId}/token`,
    statusCode: outcome.statusCode,
    outcome: outcome.error ? 'denied' : 'success',
    ipAddress: getClientIp(request),
    ...(typeof userAgent === 'string' ? { userAgent: userAgent.slice(0, 300) } : {}),
    resourceType: 'api_token',
    ...(record.tokenId ? { resourceId: record.tokenId } : {}),
    metadata: {
      ...(record.issuer ? { issuer: record.issuer.slice(0, 512) } : {}),
      ...(record.subject ? { subject: record.subject.slice(0, 512) } : {}),
      ...(record.nickname ? { nickname: record.nickname } : {}),
      ...(record.jti ? { jti: record.jti.slice(0, 256) } : {}),
      ...(record.audience ? { audience: record.audience } : {}),
      ...(record.scope ? { scope: record.scope } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(record.reason ? { reason: record.reason.slice(0, 500) } : {}),
    },
  }));
}

export const publicOAuthApiPlugin: FastifyPluginAsync = async (app) => {
  // RFC 6749 3.2: the token endpoint takes form bodies. Encapsulated: this plugin's routes only.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: MAX_TOKEN_BODY_BYTES },
    (_request, body, done) => done(null, body),
  );

  app.post('/public/oauth/:tenantId/token', { config: authz.public(), bodyLimit: MAX_TOKEN_BODY_BYTES }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    if (limited(reply, `wag-token:${clientAddressBucket(getClientIp(request))}`, ADDRESS_LIMIT, true)) return reply;
    const contentType = String(request.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/x-www-form-urlencoded')) {
      return sendTokenError(reply, new WorkloadTokenError('invalid_request', 'The token request must be sent as application/x-www-form-urlencoded'));
    }
    let tenantDbName: string | null;
    try {
      tenantDbName = await tenantDbNameOf(tenantId);
    } catch (error) {
      logger.error('Workload token endpoint could not resolve the workspace', { error });
      return sendTokenError(reply, new WorkloadTokenError('temporarily_unavailable', 'Try again shortly.', { retryAfterSeconds: 5 }));
    }
    if (!tenantDbName) return reply.code(404).header('Cache-Control', 'no-store').send({ error: 'Not found' });

    const record: WorkloadExchangeRecord = {};
    try {
      const response = await exchangeWorkloadGrant({
        tenantId,
        tenantDbName,
        params: parseTokenRequestBody(request.body),
        deps: {
          findApiToken: async (tokenId, ownerTenantId) => (await getDatabase()).findApiTokenById(tokenId, ownerTenantId),
          admit: (tokenId) => {
            const decision = checkRateLimit(`wag-token-trust:${tenantId}:${tokenId}`, TRUST_LIMIT);
            if (decision.allowed) return;
            throw new WorkloadTokenError('temporarily_unavailable', 'Too many token requests. Try again later.', {
              status: 429,
              retryAfterSeconds: Math.max(1, decision.retryAfterSeconds),
              reason: 'The rate limit of this trust was reached',
            });
          },
        },
        record,
      });
      auditExchange(request, { tenantId, tenantDbName }, record, { statusCode: 200 });
      return reply
        .code(200)
        .header('Cache-Control', 'no-store')
        .header('Pragma', 'no-cache')
        .send(response);
    } catch (error) {
      if (error instanceof WorkloadTokenError) {
        record.reason = error.reason ?? error.message;
        auditExchange(request, { tenantId, tenantDbName }, record, { statusCode: error.status, error: error.code });
        return sendTokenError(reply, error);
      }
      logger.error('Workload token endpoint failed', { error: error instanceof Error ? error.message : String(error) });
      return sendTokenError(reply, new WorkloadTokenError('temporarily_unavailable', 'Console could not answer the token request. Try again shortly.', { status: 500 }));
    }
  });

  const metadataRoute = async (request: FastifyRequest, reply: FastifyReply) => {
    if (limited(reply, `wag-metadata:${clientAddressBucket(getClientIp(request))}`, METADATA_LIMIT, false)) return reply;
    try {
      const { tenantId } = request.params as { tenantId: string };
      if (!(await tenantDbNameOf(tenantId))) return reply.code(404).send({ error: 'Not found' });
      return sendMetadata(reply, tenantId);
    } catch (error) {
      logger.error('Workload authorization server metadata error', { error });
      return reply.code(500).send({ error: 'Internal server error' });
    }
  };
  app.get('/public/oauth/:tenantId/.well-known/oauth-authorization-server', { config: authz.public() }, metadataRoute);
  app.get('/public/oauth/:tenantId/.well-known/openid-configuration', { config: authz.public() }, metadataRoute);
};

export { sendMetadata as sendWorkloadAuthorizationServerMetadata, tenantDbNameOf as workloadTenantDbNameOf };
