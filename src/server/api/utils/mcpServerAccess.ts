/**
 * The access list of an MCP server (`mcp-server.use`) at the request level: who may reach a server through a token,
 * the dashboard playground, the token hub catalog, or save a composite that republishes it. The decision itself is in
 * `lib/services/mcp/serverAccess.ts` (the engine, for the PERSON behind the request); this module turns it into what a
 * route needs: the token's server limit, the person of a token or a session, and the refusal a route sends.
 *
 * Fail closed. A question the engine cannot answer is a 503 `authorization_unavailable` (the same refusal the gates
 * send), never "allowed" and never "not found". The one deliberate exception is `mayUseServer`, the token routes' own
 * test of a single server (kept as it was): there an outage hides a restricted server and keeps an open one, as for an
 * agent run.
 */
import type { FastifyRequest } from 'fastify';
import type { IMcpServer } from '@/lib/database';
import type { ApiTokenContext } from '@/lib/services/apiTokenAuth';
import { mayUseSharedResource } from '@/lib/services/agents/sharedResourceAccess';
import {
  decideMcpServerUse,
  type McpMemberAccessError,
  type McpMemberUseCheck,
  type McpUseDecision,
} from '@/lib/services/mcp/serverAccess';
import { resourceRefusalError } from './rbac';
import { RbacAuthorizationError } from './rbacError';
import type { ApiSessionContext } from './session';

const USE_ACTION = 'mcp-server.use';
const FORBIDDEN_MESSAGE = 'You do not have access to use this MCP server.';

/** The servers a token is limited to, or null when it may reach every server of its project. */
export function tokenServerLimit(ctx: ApiTokenContext): string[] | null {
  const allowedIds = ctx.tokenRecord.allowedMcpServerIds;
  return Array.isArray(allowedIds) && allowedIds.length > 0 ? allowedIds : null;
}

/**
 * May the person a call is made for use this server: its access list, as for an agent run. The token's owner, or the
 * delegated person once delegation was honoured. An outage hides a restricted server and keeps an open one.
 */
export function mayUseServer(ctx: ApiTokenContext, server: IMcpServer): Promise<boolean> {
  return mayUseSharedResource(
    {
      tenantDbName: ctx.tenantDbName,
      tenantId: ctx.tenantId,
      caller: { userId: ctx.user?._id?.toString(), tokenId: ctx.tokenRecord._id?.toString(), source: 'mcp' },
      source: 'mcp',
    },
    { type: 'mcp-server', id: String(server._id ?? ''), key: server.key, projectId: server.projectId, access: server.access },
  );
}

/** True for the refusal a handler THROWS (403 / 503); a route that catches broadly rethrows it for its wrapper to answer. */
export function isAuthorizationRefusal(error: unknown): error is RbacAuthorizationError {
  return error instanceof RbacAuthorizationError;
}

/** The 503 for a question the engine could not decide. */
function unavailableRefusal(request: FastifyRequest, decision: McpUseDecision, projectId?: string | null): RbacAuthorizationError {
  return resourceRefusalError(request, {
    action: USE_ACTION,
    level: 'read',
    unavailable: true,
    ...(decision.decisionId ? { decisionId: decision.decisionId } : {}),
    ...(projectId ? { projectId } : {}),
  }) as RbacAuthorizationError;
}

/** The body of a 403 for a server the person may not use (it names no policy). */
function forbiddenBody(decisionId?: string): Record<string, unknown> {
  return {
    error: FORBIDDEN_MESSAGE,
    code: 'forbidden',
    message: FORBIDDEN_MESSAGE,
    service: 'mcp',
    required: 'read',
    ...(decisionId ? { decisionId } : {}),
  };
}

// ── token hub catalog ─────────────────────────────────────────────────────

/**
 * The servers a token's hub catalog may list or describe: those inside the token's server limit that the person behind
 * the token may use. A server the token may not see is left out as if it were not a member of the hub. The first
 * answer the engine cannot give throws the 503 (the catalog is not answered half).
 *
 * The question SHAPES the list, so it is asked quietly: a server left out is not a refusal and writes no decision-log
 * line or audit row (a call to that server, through a token or a composite, is asked loudly and is recorded). One
 * server is asked about once per request, however many hubs name it; the caller bounds how many are asked at the
 * same time (`CATALOG_ACCESS_CONCURRENCY` in the hub service).
 */
export function tokenCatalogVisibility(request: FastifyRequest, ctx: ApiTokenContext): (server: IMcpServer) => Promise<boolean> {
  const limit = tokenServerLimit(ctx)?.map(String) ?? null;
  const caller = { userId: ctx.user?._id?.toString(), tokenId: ctx.tokenRecord._id?.toString(), source: 'mcp' as const };
  const asked = new Map<string, Promise<boolean>>();
  const ask = async (server: IMcpServer): Promise<boolean> => {
    const decision = await decideMcpServerUse(
      { tenantDbName: ctx.tenantDbName, tenantId: ctx.tenantId, caller, source: 'mcp' },
      server,
      { quiet: true },
    );
    if (decision.unavailable) throw unavailableRefusal(request, decision, ctx.projectId);
    return decision.allowed;
  };
  return async (server) => {
    const id = String(server._id ?? '');
    if (limit && !limit.includes(id)) return false;
    if (!id) return ask(server);
    let answer = asked.get(id);
    if (!answer) {
      answer = ask(server);
      asked.set(id, answer);
    }
    return answer;
  };
}

// ── dashboard (session) ───────────────────────────────────────────────────

type SessionPerson = Pick<ApiSessionContext, 'tenantDbName' | 'tenantId' | 'userId'>;

/**
 * May the signed-in person use this server (the playground)? An administrator the list does not admit is refused as
 * well: the list is a boundary. A refusal comes back as the 403 body to send; an outage THROWS the 503.
 */
export async function sessionMayUseServer(
  request: FastifyRequest,
  session: SessionPerson,
  server: IMcpServer,
): Promise<{ allowed: true } | { allowed: false; body: Record<string, unknown> }> {
  const decision = await decideMcpServerUse(
    {
      tenantDbName: session.tenantDbName,
      tenantId: session.tenantId,
      caller: { userId: session.userId, source: 'playground' },
      source: 'playground',
    },
    server,
  );
  if (decision.unavailable) throw unavailableRefusal(request, decision, server.projectId);
  if (decision.allowed) return { allowed: true };
  if (decision.decisionId) request.iamDecisionId = decision.decisionId;
  return { allowed: false, body: forbiddenBody(decision.decisionId) };
}

/**
 * The answer a person saving a composite gives for each member (`createMcpServer` / `updateMcpServer`
 * `canUseCompositeMember`): may they use it? An outage throws the 503.
 */
export function sessionMemberUseCheck(request: FastifyRequest, session: SessionPerson): McpMemberUseCheck {
  return async (member) => {
    const decision = await decideMcpServerUse(
      {
        tenantDbName: session.tenantDbName,
        tenantId: session.tenantId,
        caller: { userId: session.userId, source: 'console' },
        source: 'console',
      },
      member,
    );
    if (decision.unavailable) throw unavailableRefusal(request, decision, member.projectId);
    if (!decision.allowed && decision.decisionId) request.iamDecisionId = decision.decisionId;
    return decision.allowed;
  };
}

/**
 * The 403 body for a refusal of a composite member. Saving a composite no longer throws one (a member the saver may not
 * use is refused like an id that does not exist, `memberNotAvailableError` in `serverAccess.ts`: a 400 that names no
 * server); the `isMcpMemberAccessError` branches of the dashboard create and edit routes that still send this are
 * unreachable and can go with it.
 */
export function mcpMemberAccessBody(error: McpMemberAccessError): Record<string, unknown> {
  return {
    error: error.message,
    code: 'mcp_member_access_forbidden',
    field: 'compositeConfig',
    memberKey: error.memberKey,
  };
}
