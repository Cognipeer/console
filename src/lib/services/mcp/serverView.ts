import type { DatabaseProvider, IMcpExposureConfig, IMcpServer, McpSourceType } from '@/lib/database';
import type { IMcpHeaderAuthConfig } from '@/lib/database/provider/types';
import { getInternalMcpProvider } from './internal/registry';
import type { InternalMcpProvider } from './internal/types';
import { getCompositeConfig } from './composite';
import { publicHeaderAuth, readHeaderAuth } from './headerAuth';

export const DEFAULT_MCP_EXPOSURE: IMcpExposureConfig = {
  protocols: ['streamable-http', 'sse'],
  accessMode: 'token',
};

export function resolveSourceType(server: Pick<IMcpServer, 'sourceType'>): McpSourceType {
  return server.sourceType ?? 'openapi';
}

/**
 * Some internal providers reach past the console — a browser reaches whatever
 * address the console can, a sandbox runs code — so a server on one is called
 * with a token only: neither the server itself nor a composite that includes it
 * can be public (`InternalMcpProvider.tokenOnly`).
 */
export function tokenOnlyMessage(provider: Pick<InternalMcpProvider, 'label'>): string {
  return `A ${provider.label.toLowerCase()} server is available with an API token only: it cannot be public, and neither can a composite server that includes it.`;
}

/** The token-only provider an internal-source server is built on, or null. */
export function tokenOnlyProviderOf(server: Pick<IMcpServer, 'sourceType' | 'metadata'>): InternalMcpProvider | null {
  if (resolveSourceType(server) !== 'internal') return null;
  const internal = (server.metadata as Record<string, unknown> | undefined)?.internal as { provider?: unknown } | undefined;
  const provider = typeof internal?.provider === 'string' ? getInternalMcpProvider(internal.provider) : undefined;
  return provider?.tokenOnly ? provider : null;
}

/** An internal-source server on a token-only provider (a browser, a sandbox). */
export function isTokenOnlyServer(server: Pick<IMcpServer, 'sourceType' | 'metadata'>): boolean {
  return tokenOnlyProviderOf(server) !== null;
}

/**
 * The token-only provider a server reaches — its own, or a composite member's — else null (members are read
 * from the current tenant database).
 */
export async function reachedTokenOnlyProvider(
  db: DatabaseProvider,
  server: Pick<IMcpServer, 'sourceType' | 'metadata'>,
): Promise<InternalMcpProvider | null> {
  const own = tokenOnlyProviderOf(server);
  if (own) return own;
  if (resolveSourceType(server) !== 'composite') return null;
  for (const member of getCompositeConfig(server).members) {
    const record = await db.findMcpServerById(member.serverId);
    const reached = record ? tokenOnlyProviderOf(record) : null;
    if (reached) return reached;
  }
  return null;
}

/** A token-only server, or a composite with a token-only member. */
export async function reachesTokenOnlyServer(
  db: DatabaseProvider,
  server: Pick<IMcpServer, 'sourceType' | 'metadata'>,
): Promise<boolean> {
  return (await reachedTokenOnlyProvider(db, server)) !== null;
}

/**
 * The one place an exposure object is put together (the read path and the write path both come through here), so
 * the keys always come in the same order and the audit diff (a JSON compare) never reports a change that is not one.
 * `headerAuth` is added only when there is one: never `undefined` or `null` inside `exposure`, which MongoDB would
 * store as `null`.
 */
export function buildExposure(
  protocols: IMcpExposureConfig['protocols'],
  accessMode: IMcpExposureConfig['accessMode'],
  headerAuth?: IMcpHeaderAuthConfig,
): IMcpExposureConfig {
  return headerAuth
    ? { protocols, accessMode, headerAuth: { enabled: headerAuth.enabled, headerName: headerAuth.headerName } }
    : { protocols, accessMode };
}

/**
 * A server's exposure as API clients see it: the dashboard and client views (`serialize.ts`) and the audit diff
 * (`serverCrud.ts`) take it from here. Header authentication is projected to its public part (`publicHeaderAuth`),
 * so whatever else a stored setting holds never reaches a client or the audit trail.
 */
export function resolveExposure(server: Pick<IMcpServer, 'exposure'>): IMcpExposureConfig {
  const exposure = server.exposure;
  // Strict: a stored `null`, a malformed value or a name reserved since it was saved reads as off.
  const headerAuth = publicHeaderAuth(readHeaderAuth(exposure));
  if (!exposure || !Array.isArray(exposure.protocols) || exposure.protocols.length === 0) {
    return headerAuth
      ? buildExposure([...DEFAULT_MCP_EXPOSURE.protocols], DEFAULT_MCP_EXPOSURE.accessMode, headerAuth)
      : DEFAULT_MCP_EXPOSURE;
  }
  return buildExposure(exposure.protocols, exposure.accessMode === 'public' ? 'public' : 'token', headerAuth);
}
