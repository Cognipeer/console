/**
 * Who may decide where a provider's stored credentials are sent, asked from inside other routes (agents).
 *
 * A connected agent that names a provider sends that provider's secret to its endpoint, so choosing the provider,
 * or moving the endpoint while one is named, is the same decision as changing where the provider itself connects.
 * It is asked of the same people: Providers admin in the project (decided by the engine, the token's scope as a
 * cap), and for an API token also an owner or admin account (what `PATCH /client/v1/providers/:id` requires before
 * a token changes a provider's connection target). Reading Providers is not enough: it never shows a credential.
 */

import type { FastifyRequest } from 'fastify';
import type { ApiTokenContext } from '@/lib/services/apiTokenAuth';
import { serviceActionAllowedForRequest } from '../fastify-utils';
import { canUseTenantProviderScope } from '../clientGrantPolicy';

/**
 * May the caller decide where the credentials of the providers of `projectId` are sent? Quietly asked of the engine.
 * `token`: the caller's API token context, on the client API.
 */
export async function requestMayUseProviderCredentials(
  request: FastifyRequest,
  projectId: string,
  token?: ApiTokenContext,
): Promise<boolean> {
  if (token && !canUseTenantProviderScope(token)) return false;
  return serviceActionAllowedForRequest(request, 'providers', 'admin', { projectId });
}
