/**
 * The OAuth discovery documents that live at the root of the host (RFC 8615), outside `/api`:
 *
 *   GET /.well-known/oauth-authorization-server/api/public/oauth/:tenantId   RFC 8414 metadata of a workspace's
 *   GET /.well-known/openid-configuration/api/public/oauth/:tenantId         authorization server for workload
 *                                                                            authorization grants (path insertion)
 *   GET /.well-known/oauth-protected-resource/api/t/:tenantId/client/v1/...  RFC 9728 metadata of a workspace-qualified
 *                                                                            client API URL (MCP endpoints, agents, A2A)
 *
 * An MCP client that meets a 401 on `/api/t/<tenantId>/client/v1/mcp/<server>/message` follows the
 * `resource_metadata` of its `WWW-Authenticate` here, finds the workspace's authorization server, and exchanges its
 * platform's grant there (lib/iam/workloadAuthorizationServer.ts). Public data only; rate limited per client address.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createLogger } from '@/lib/core/logger';
import { workloadProtectedResourceMetadata, splitTenantQualifiedPath } from '@/lib/iam/workloadAuthorizationServer';
import { checkRateLimit } from '@/lib/services/auth/rateLimiter';
import { clientAddressBucket } from '@/lib/services/mcp/publicGuard';
import { getClientIp } from './api/fastify-utils';
import { sendWorkloadAuthorizationServerMetadata, workloadTenantDbNameOf } from './api/plugins/public-oauth';
import { isApplicationReady } from './bootstrap';

const logger = createLogger('well-known');

const RATE_LIMIT = { maxAttempts: 120, windowSeconds: 60 };
const PRM_PREFIX = '/.well-known/oauth-protected-resource';
const MAX_AGE_SECONDS = 300;

function refused(request: FastifyRequest, reply: FastifyReply): boolean {
  if (!isApplicationReady()) {
    void reply.code(503).header('Retry-After', '5').send({ error: 'Server is still starting up. Retry shortly.' });
    return true;
  }
  const decision = checkRateLimit(`well-known:${clientAddressBucket(getClientIp(request))}`, RATE_LIMIT);
  if (decision.allowed) return false;
  void reply.code(429).header('Retry-After', String(Math.max(1, decision.retryAfterSeconds))).send({ error: 'Too many requests' });
  return true;
}

async function authorizationServerMetadata(request: FastifyRequest, reply: FastifyReply) {
  if (refused(request, reply)) return reply;
  try {
    const { tenantId } = request.params as { tenantId: string };
    if (!(await workloadTenantDbNameOf(tenantId))) return reply.code(404).send({ error: 'Not found' });
    return sendWorkloadAuthorizationServerMetadata(reply, tenantId);
  } catch (error) {
    logger.error('Authorization server metadata error', { error });
    return reply.code(500).send({ error: 'Internal server error' });
  }
}

async function protectedResourceMetadata(request: FastifyRequest, reply: FastifyReply) {
  if (refused(request, reply)) return reply;
  try {
    const raw = (request.raw.url ?? '').split('?')[0] ?? '';
    const resourcePath = raw.slice(PRM_PREFIX.length);
    const split = splitTenantQualifiedPath(resourcePath.replace(/\/+$/, ''));
    const metadata = split ? workloadProtectedResourceMetadata(resourcePath) : null;
    if (!split || !metadata || !(await workloadTenantDbNameOf(split.tenantId))) return reply.code(404).send({ error: 'Not found' });
    return reply
      .code(200)
      .header('Cache-Control', `public, max-age=${MAX_AGE_SECONDS}`)
      .header('Access-Control-Allow-Origin', '*')
      .header('Content-Type', 'application/json; charset=utf-8')
      .send(metadata);
  } catch (error) {
    logger.error('Protected resource metadata error', { error });
    return reply.code(500).send({ error: 'Internal server error' });
  }
}

/** Register the root discovery routes (before the Next.js hand-off, which would otherwise answer them). */
export async function registerWellKnownRoutes(app: FastifyInstance): Promise<void> {
  app.get('/.well-known/oauth-authorization-server/api/public/oauth/:tenantId', authorizationServerMetadata);
  app.get('/.well-known/openid-configuration/api/public/oauth/:tenantId', authorizationServerMetadata);
  app.get(`${PRM_PREFIX}/*`, protectedResourceMetadata);
}
