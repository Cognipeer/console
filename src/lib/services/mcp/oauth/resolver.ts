/**
 * The access token of an `oauth2` MCP upstream at call time: a connection of the server's OAuth app
 * (Settings → OAuth apps), for the owner the call uses (owner.ts). The registry (lib/services/oauth/resolver.ts)
 * checks on every call that the app is on, that this server's kind of use and project may use it, that the server's
 * address is one of its hosts and that the scopes are allowed and granted; it renews the token before it ends (once
 * across nodes) and when the upstream refuses it (remoteMcpClient `renewAfterUnauthorized`).
 *
 * What the owner can fix by signing in (no connection, a revoked grant, too few scopes) ends in
 * `McpOAuthRequiredError` (`auth_required`): a structured outcome a surface turns into "Connect". What only an
 * administrator can fix (no app chosen, the app turned off or not allowed here) is a configuration error.
 *
 * The tenant is the one the caller's database is bound to (tool calls and the routes bind it).
 */
import { getDatabase, type IMcpServer } from '@/lib/database';
import type { RenewalOptions } from '@/lib/oauth';
import { isOAuthUseError, resolveOAuthAccessToken, type OAuthUseError } from '@/lib/services/oauth';
import { McpOAuthRequiredError, McpServerConfigError } from '../errors';
import type { RemoteAuthProvider } from '../remoteMcpClient';
import type { McpOAuthOwner } from './owner';

/** The kind of use an MCP server is to its OAuth app: a person's own server (portal) is `personal`. */
export function mcpOAuthConsumerOf(server: Pick<IMcpServer, 'owner'>): 'mcp' | 'personal' {
  return server.owner?.kind === 'person' ? 'personal' : 'mcp';
}

function requiredError(server: IMcpServer, owner: McpOAuthOwner, reason: 'not_connected' | 'needs_reauth'): McpOAuthRequiredError {
  const scopes = server.upstreamAuth?.oauth?.scopes;
  return new McpOAuthRequiredError({
    serverId: String(server._id ?? ''),
    serverKey: server.key,
    serverName: server.name,
    ownerType: owner.ownerType,
    reason,
    ...(scopes?.length ? { scopes } : {}),
  });
}

/** A registry refusal as the MCP outcome: the owner signs in, or an administrator fixes the settings. */
function mcpErrorOf(server: IMcpServer, owner: McpOAuthOwner, error: OAuthUseError): Error {
  if (error.reason === 'not_connected') return requiredError(server, owner, 'not_connected');
  if (error.needsConnect) return requiredError(server, owner, 'needs_reauth');
  return new McpServerConfigError(`MCP server "${server.name}": ${error.message}`);
}

export interface ResolveOptions {
  /** The access token the upstream just refused with 401: never handed out again. */
  rejected?: string;
  renewal?: RenewalOptions;
}

/** The access token for one call of `server` with `owner`'s connection. */
export async function resolveMcpOAuthToken(server: IMcpServer, owner: McpOAuthOwner, options: ResolveOptions = {}): Promise<string> {
  const oauth = server.upstreamAuth?.oauth;
  if (server.upstreamAuth?.type !== 'oauth2' || !oauth) throw new McpServerConfigError('This MCP server does not use OAuth');
  if (!oauth.appId) throw new McpServerConfigError(`MCP server "${server.name}" has no OAuth app; choose one in its settings`);
  if (!server.remoteConfig?.url) throw new McpServerConfigError(`MCP server "${server.name}" has no remote MCP URL`);
  const tenantDbName = (await getDatabase()).getCurrentTenantDbName?.();
  if (!tenantDbName) throw new Error('No workspace is bound to this call');
  try {
    const token = await resolveOAuthAccessToken({ tenantDbName }, {
      appId: oauth.appId,
      consumer: mcpOAuthConsumerOf(server),
      ...(server.projectId ? { projectId: server.projectId } : {}),
      owner: owner.ownerType === 'user' ? { ownerType: 'user', ownerId: owner.ownerId } : 'shared',
      ...(oauth.resource ? { resource: oauth.resource } : {}),
      scopes: oauth.scopes ?? [],
      target: server.remoteConfig.url,
      ...(options.rejected ? { rejectedToken: options.rejected } : {}),
    }, options.renewal);
    return token.accessToken;
  } catch (error) {
    throw isOAuthUseError(error) ? mcpErrorOf(server, owner, error) : error;
  }
}

const bearerOf = (headers: Record<string, string>): string | undefined => {
  const value = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  return value ? /^Bearer\s+(.+)$/i.exec(value)?.[1] : undefined;
};

/** A provider of OAuth headers for one call (remoteMcpClient), with the tokens it handed out for masking. */
export interface McpOAuthAuthProvider extends RemoteAuthProvider {
  /** The access tokens this provider handed out: masked out of results, errors and logs. */
  issuedTokens(): string[];
}

export interface McpOAuthProviderOptions {
  /**
   * The connection to use when `owner` has none at all (`user_then_tenant`: the shared one). A connection of
   * `owner` that needs a new sign-in is not replaced by it: the person is asked to sign in again.
   */
  fallback?: McpOAuthOwner;
  renewal?: RenewalOptions;
}

export function mcpOAuthAuthProvider(server: IMcpServer, owner: McpOAuthOwner, options: McpOAuthProviderOptions = {}): McpOAuthAuthProvider {
  const { fallback, renewal } = options;
  const issued = new Set<string>();
  // The owner whose token was handed out last: a 401 renews that one.
  let current = owner;
  const headersFor = (token: string) => {
    issued.add(token);
    return { Authorization: `Bearer ${token}` };
  };
  const resolve = async (rejected?: string) => {
    try {
      return await resolveMcpOAuthToken(server, current, { ...(rejected ? { rejected } : {}), ...(renewal ? { renewal } : {}) });
    } catch (error) {
      const noConnection = error instanceof McpOAuthRequiredError && error.detail.reason === 'not_connected';
      if (!noConnection || !fallback || current === fallback) throw error;
      current = fallback;
      return resolveMcpOAuthToken(server, current, renewal ? { renewal } : {});
    }
  };
  return {
    async headers() {
      return headersFor(await resolve());
    },
    async renewAfterUnauthorized(rejectedHeaders) {
      const token = bearerOf(rejectedHeaders);
      const next = await resolve(token);
      return next === token ? null : headersFor(next);
    },
    issuedTokens: () => [...issued],
  };
}
