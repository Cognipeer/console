import type { FastifyReply, FastifyRequest } from 'fastify';
import type { JWTPayload } from '@/lib/license/token-manager';
import type { ApiTokenContext } from '@/lib/services/apiTokenAuth';
import type { IUser } from '@/lib/database';
import type { PermissionService } from '@/lib/security/rbac';
import type { McpHeaderAuthMarker } from './mcpHeaderCredential';

export interface CookieMutation {
  action: 'set' | 'delete';
  name: string;
  value?: string;
  options?: {
    domain?: string;
    expires?: Date;
    httpOnly?: boolean;
    maxAge?: number;
    path?: string;
    sameSite?: 'lax' | 'strict' | 'none';
    secure?: boolean;
  };
}

export interface ApiRequestContextHeaders {
  [headerName: string]: string;
}

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * Route `config` of the MCP protocol routes only (message, POST sse, GET sse): the global hook may take the API
     * token from a custom header there (see `mcpHeaderCredential.ts`). Never set on any other route.
     */
    mcpHeaderAuth?: boolean;
  }

  interface FastifyRequest {
    apiContextHeaders?: ApiRequestContextHeaders;
    apiRequestId?: string;
    apiSession?: JWTPayload;
    apiTokenContext?: ApiTokenContext;
    rbacUser?: IUser;
    /**
     * Set when the response status was forwarded from an upstream model
     * provider rather than decided by our own auth layer, so a provider's 401
     * is not recorded in the security audit trail as a denied user request.
     */
    upstreamStatusForwarded?: boolean;
    /**
     * Set when the authorization engine refused this request (iam/enforce.ts), so
     * the audit row can carry the decisionId the caller was shown:
     * `forbidden` (403, a decision), `route_not_declared` (403),
     * `authorization_unavailable` (503, the engine could not decide) or
     * `delegation_refused` (a call that tried to act for a person was not let in:
     * 401/403/503, the typed reason is in `reasons`).
     */
    iamDenial?: {
      code: 'forbidden' | 'route_not_declared' | 'authorization_unavailable' | 'delegation_refused';
      decisionId?: string;
      service?: string;
      required?: string;
      /** Engine denials: the gate action, the project context and the deciding policies (audit only). */
      action?: string;
      projectId?: string | null;
      reasons?: string[];
      policyIds?: string[];
      /** The address the engine evaluated (getAuthzClientIp), so a replay of the decision uses the same one. */
      ip?: string;
    };
    /**
     * Decision id of a refusal made by a handler-level check
     * (authorizeServiceForRequest). A 403 answer carries it as X-Decision-Id.
     */
    iamDecisionId?: string;
    /**
     * The permission service the request was admitted on: the gate's (for a route open to several services, the
     * one that allowed it), or the one a handler authorized for the resource it resolved. Audit rows name it.
     */
    iamGateService?: PermissionService;
    /**
     * Set by `admitMcpHeaderCredential` when the API token arrived in a custom header of an MCP protocol route (it
     * was moved into `Authorization`): the header NAME only, and the gate's refusal reason. Never the value.
     */
    mcpHeaderAuth?: McpHeaderAuthMarker;
  }
}

export type RouteInvocation = (
  request: FastifyRequest,
  reply: FastifyReply,
) => Promise<void>;
