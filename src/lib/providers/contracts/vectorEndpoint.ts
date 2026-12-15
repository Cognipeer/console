/**
 * The network policy of the vector store drivers: the one the file stores follow (see `providerEndpointGuard`).
 *
 * A driver applies it twice. `validateSettings` vets the server it would dial when the provider is saved or tested, and
 * `createRuntime` vets it again (a stored row, a name that answers differently by now) and gives its client a transport
 * that checks the address when a connection is opened. Both work on the EFFECTIVE server: what the client ends up
 * dialling, defaults included, not the field as it was typed.
 *
 * Where private targets are not blocked for the organization (a self-hosted install by default) nothing is checked and
 * the client keeps its own transport.
 */
import { Agent, buildConnector } from 'undici';
import { createGuardedLookup, privateNetworkBlockApplies, type OutboundGuardOptions } from '@/lib/security/outboundFetch';
import { assertProviderUrlAllowed, endpointGuardOptions } from '@/lib/services/providers/providerEndpointGuard';
import type { ProviderContext } from '../types';

/** Whose connection it is: the parts of a `ProviderContext` the policy depends on. */
export type VectorEndpointOwner = Partial<Pick<ProviderContext, 'tenantId' | 'operatorConnection'>>;

/**
 * The guard options to connect under, or `undefined` when the policy blocks nothing for `owner`: a deployment that
 * allows private targets, or a connection the operator configured (a platform provider), which is theirs to place
 * inside their own network.
 */
export function blockingVectorGuard(owner: VectorEndpointOwner): { options: OutboundGuardOptions | undefined } | undefined {
  if (owner.operatorConnection === true) return undefined;
  const options = endpointGuardOptions(owner.tenantId);
  return privateNetworkBlockApplies('', options) ? { options } : undefined;
}

/** A setting or credential as text: trimmed, and empty when it is not text (provider settings are free-form JSON). */
export function endpointText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Vets the URL a driver dials. Throws `ProviderEndpointError` naming `field`. */
export async function assertVectorUrlAllowed(field: string, url: string, owner: VectorEndpointOwner): Promise<void> {
  if (!blockingVectorGuard(owner)) return;
  await assertProviderUrlAllowed(field, url, { tenantId: owner.tenantId });
}

/**
 * `RequestInit` fields for a client that calls the global `fetch`: names are checked when a connection is opened, and a
 * redirect fails the request, since the address it names was never vetted. `undefined` where the policy blocks nothing.
 */
export function guardedVectorFetchOptions(owner: VectorEndpointOwner): Record<string, unknown> | undefined {
  const guard = blockingVectorGuard(owner);
  if (!guard) return undefined;
  return {
    dispatcher: new Agent({ connect: buildConnector({ lookup: createGuardedLookup(guard.options) }) }),
    redirect: 'error',
  };
}
