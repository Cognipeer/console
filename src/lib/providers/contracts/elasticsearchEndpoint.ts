/**
 * The server the three Elasticsearch drivers (generic, Cloud, self-hosted) connect to, and the network policy for it
 * (see `vectorEndpoint`).
 */
import { createGuardedLookup } from '@/lib/security/outboundFetch';
import { ProviderSettingsError } from '../errors';
import { assertVectorUrlAllowed, blockingVectorGuard, type VectorEndpointOwner } from './vectorEndpoint';

/**
 * The node URL in a Cloud ID, built the way the Elasticsearch client builds it: `<name>:<base64 of host$instance$...>`
 * names `https://<instance>.<host>`. Throws `ProviderSettingsError` for an ID the client would refuse.
 */
function cloudIdNodeUrl(cloudId: string): string {
  const parts = cloudId.split(':');
  const [host, instance] = parts.length === 2 ? Buffer.from(parts[1], 'base64').toString().split('$') : [];
  if (!host || !instance) {
    throw new ProviderSettingsError('cloudId', 'Cloud ID must have the form "<cluster-name>:<base64-endpoint>".');
  }
  return `https://${instance}.${host}`;
}

/**
 * Vets the node the client would connect to. The Cloud ID wins over the node URL, as it does in the drivers. With
 * neither there is nothing to vet: the driver itself asks for one.
 */
export async function assertElasticsearchNodeAllowed(
  server: { node?: unknown; cloudId?: unknown },
  owner: VectorEndpointOwner,
): Promise<void> {
  if (!blockingVectorGuard(owner)) return;
  const field = server.cloudId ? 'cloudId' : 'node';
  const value = server[field];
  if (!value) return;
  // The client also takes lists and objects here; the form offers one text, and only that is vetted.
  if (typeof value !== 'string') throw new ProviderSettingsError(field, 'must be text.');
  await assertVectorUrlAllowed(field, field === 'cloudId' ? cloudIdNodeUrl(value.trim()) : value.trim(), owner);
}

/**
 * Client options that check an address when a connection is opened; none where the policy blocks nothing. The client
 * hands `tls` to its connector for http and https nodes alike, and it never follows a redirect.
 */
export function elasticsearchTransportOptions(owner: VectorEndpointOwner): Record<string, unknown> {
  const guard = blockingVectorGuard(owner);
  return guard ? { tls: { lookup: createGuardedLookup(guard.options) } } : {};
}
