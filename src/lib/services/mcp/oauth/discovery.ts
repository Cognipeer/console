/**
 * Finding an MCP server's authorization server, as the MCP authorization spec describes it: the server's 401 names
 * its protected resource metadata (RFC 9728), which names the authorization server, whose metadata (RFC 8414 /
 * OpenID Connect discovery) gives the endpoints. Servers written to the 2025-03-26 spec publish the authorization
 * server metadata at their own origin instead; that is tried last. What is found fills the server's settings, or a
 * client registered for the server (lib/services/oauth/dynamic.ts).
 */
import { safeFetch, type OutboundGuardOptions } from '@/lib/security/outboundFetch';
import {
  fetchAuthorizationServerMetadata,
  fetchProtectedResourceMetadata,
  parseBearerChallenge,
  type AuthorizationServerMetadata,
} from '@/lib/oauth';
import type { OAuthAppClientAuth as McpOAuthClientAuth } from '@/lib/database';
import { McpServerConfigError } from '../errors';
import { isAllowedOAuthAddress } from './config';

const PROBE_TIMEOUT_MS = 10_000;

export interface McpOAuthDiscovery {
  issuer: string;
  authorizationEndpoint?: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  registrationEndpoint?: string;
  /** The scopes the MCP server says it uses (RFC 9728 `scopes_supported`, or the 401's `scope`). */
  scopes?: string[];
  /** The resource indicator to send (RFC 8707): the protected resource's identifier. */
  resource?: string;
  /** The client authentication to use with a client secret, from what the token endpoint supports. */
  clientAuth?: McpOAuthClientAuth;
  /** The authorization server offers dynamic client registration. */
  dynamicRegistration: boolean;
  /** S256 PKCE: `true` listed, `null` the metadata says nothing (sent anyway). A server that lists only others is refused. */
  pkceS256: true | null;
  grantTypes?: string[];
  /** Where the authorization server came from. */
  source: 'protected_resource' | 'origin';
  discoveredAt: string;
}

/** The `WWW-Authenticate` challenge of an unauthenticated `initialize` (the server's 401). */
/** The outbound policy of discovery and registration calls (`mcpOAuthGuardOf`); absent = the deployment's. */
export interface McpOAuthCallOptions {
  guard?: OutboundGuardOptions;
}

async function probeChallenge(url: string, guard: OutboundGuardOptions | undefined): Promise<Record<string, string> | null> {
  try {
    const response = await safeFetch(
      url,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cognipeer-mcp-gateway', version: '1.0.0' } },
        }),
      },
      { ...(guard ?? {}), timeoutMs: PROBE_TIMEOUT_MS, followRedirects: false },
    );
    const challenge = response.status === 401 ? parseBearerChallenge(response.headers.get('www-authenticate')) : null;
    await response.body?.cancel().catch(() => undefined);
    return challenge;
  } catch {
    return null;
  }
}

/** With a client secret: `client_secret_post` when offered, else `client_secret_basic` (RFC 8414's default). */
function clientAuthOf(metadata: AuthorizationServerMetadata): McpOAuthClientAuth | undefined {
  const methods = metadata.tokenEndpointAuthMethodsSupported;
  if (!methods) return undefined;
  if (methods.includes('client_secret_post')) return 'client_secret_post';
  if (methods.includes('client_secret_basic')) return 'client_secret_basic';
  if (methods.includes('none')) return 'none';
  return undefined;
}

/**
 * The OAuth settings of the MCP server at `url`. Throws `McpServerConfigError` with a message an admin can act on
 * when nothing is published, an address is not https, or the server cannot do PKCE with S256.
 */
export async function discoverMcpOAuth(url: string, options: McpOAuthCallOptions = {}): Promise<McpOAuthDiscovery> {
  if (!isAllowedOAuthAddress(url)) throw new McpServerConfigError('The MCP server URL must be an https URL');
  const guard = options.guard;
  const lookup = guard ? { guard } : {};
  const challenge = await probeChallenge(url, guard);
  const protectedResource = await fetchProtectedResourceMetadata(url, challenge?.resource_metadata, lookup);
  let metadata: AuthorizationServerMetadata | null = null;
  let source: McpOAuthDiscovery['source'] = 'protected_resource';
  for (const issuer of protectedResource?.authorizationServers ?? []) {
    if (!isAllowedOAuthAddress(issuer)) continue;
    metadata = await fetchAuthorizationServerMetadata(issuer, lookup);
    if (metadata) break;
  }
  if (!metadata && !protectedResource) {
    source = 'origin';
    metadata = await fetchAuthorizationServerMetadata(new URL(url).origin, lookup);
  }
  if (!metadata) {
    throw new McpServerConfigError(
      protectedResource
        ? 'The MCP server names its authorization server, but that server publishes no OAuth metadata; enter the endpoints'
        : 'The MCP server publishes no OAuth metadata; enter the authorization server endpoints',
    );
  }
  for (const address of [metadata.tokenEndpoint, metadata.authorizationEndpoint, metadata.revocationEndpoint, metadata.registrationEndpoint]) {
    if (address && !isAllowedOAuthAddress(address)) {
      throw new McpServerConfigError('The authorization server publishes an endpoint that is not https');
    }
  }
  const methods = metadata.codeChallengeMethodsSupported;
  if (methods && !methods.includes('S256')) {
    throw new McpServerConfigError('The authorization server does not support PKCE with S256; it cannot be connected');
  }
  const scopes = protectedResource?.scopesSupported
    ?? (challenge?.scope ? challenge.scope.split(/\s+/).filter(Boolean) : undefined);
  const resource = protectedResource?.resource && isAllowedOAuthAddress(protectedResource.resource)
    ? protectedResource.resource
    : protectedResource ? url : undefined;
  const clientAuth = clientAuthOf(metadata);
  return {
    issuer: metadata.issuer,
    ...(metadata.authorizationEndpoint ? { authorizationEndpoint: metadata.authorizationEndpoint } : {}),
    tokenEndpoint: metadata.tokenEndpoint,
    ...(metadata.revocationEndpoint ? { revocationEndpoint: metadata.revocationEndpoint } : {}),
    ...(metadata.registrationEndpoint ? { registrationEndpoint: metadata.registrationEndpoint } : {}),
    ...(scopes?.length ? { scopes: scopes.slice(0, 50) } : {}),
    ...(resource ? { resource } : {}),
    ...(clientAuth ? { clientAuth } : {}),
    dynamicRegistration: Boolean(metadata.registrationEndpoint),
    pkceS256: methods ? true : null,
    ...(metadata.grantTypesSupported ? { grantTypes: metadata.grantTypesSupported } : {}),
    source,
    discoveredAt: new Date().toISOString(),
  };
}
