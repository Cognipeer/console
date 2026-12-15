/**
 * Who may choose where Console's workload authorization grants go, asked from inside other routes.
 *
 * An MCP server or a connected agent set to `workload_grant` makes Console sign a grant for the calling agent (or the
 * workspace's Console workload), exchange it at an authorization server and hand the access token to the server's
 * address. Turning that on, changing its settings or moving the address while it is on is the decision of the
 * service's administrators (MCP admin for MCP servers, Agents admin for connected agents) in the project, like
 * publishing an MCP server at its public URL.
 */

import type { FastifyRequest } from 'fastify';
import { serviceActionAllowedForRequest } from '../fastify-utils';

export function requestMayUseWorkloadGrant(
  request: FastifyRequest,
  service: 'mcp' | 'agents',
  projectId: string | undefined,
): Promise<boolean> {
  return serviceActionAllowedForRequest(request, service, 'admin', projectId ? { projectId } : {});
}
