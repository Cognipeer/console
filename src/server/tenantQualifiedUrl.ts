/**
 * The workspace-qualified client API: `/api/t/<tenantId>/client/v1/...` is served by the route of
 * `/api/client/v1/...`, the URL rewritten before routing (Fastify `rewriteUrl`), so every client API route - the MCP
 * gateway, the agents, A2A - has a form that names its workspace. The client API URLs carry no workspace (the token
 * does), and an OAuth client that discovers its authorization server by itself (RFC 9728, the MCP authorization
 * spec) needs the URL to lead to one: the workload authorization server of that workspace
 * (lib/iam/workloadAuthorizationServer.ts).
 *
 * The workspace a request named is remembered for it (`tenantHintOf`): the client API refuses a token of any other
 * workspace on such a URL, and answers a request without a usable token with a `WWW-Authenticate` challenge that
 * names the URL's protected resource metadata.
 */

import type { IncomingMessage } from 'node:http';
import { TENANT_QUALIFIED_API_PREFIX, splitTenantQualifiedPath } from '@/lib/iam/workloadAuthorizationServer';

const hints = new WeakMap<IncomingMessage, { tenantId: string; originalPath: string }>();

/** The URL a request is routed by: the client API path for a workspace-qualified URL, the URL itself otherwise. */
export function rewriteTenantQualifiedUrl(req: IncomingMessage): string {
  const url = req.url ?? '/';
  if (!url.startsWith(TENANT_QUALIFIED_API_PREFIX)) return url;
  const queryAt = url.indexOf('?');
  const path = queryAt === -1 ? url : url.slice(0, queryAt);
  const split = splitTenantQualifiedPath(path);
  if (!split) return url;
  hints.set(req, { tenantId: split.tenantId, originalPath: path });
  return split.path + (queryAt === -1 ? '' : url.slice(queryAt));
}

/** The workspace a workspace-qualified request named; undefined for every other request. */
export function tenantHintOf(req: IncomingMessage): string | undefined {
  return hints.get(req)?.tenantId;
}

/** The path a workspace-qualified request was sent to (before the rewrite); undefined for every other request. */
export function tenantQualifiedPathOf(req: IncomingMessage): string | undefined {
  return hints.get(req)?.originalPath;
}
