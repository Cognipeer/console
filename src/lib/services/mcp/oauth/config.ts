/**
 * The OAuth settings of an `oauth2` MCP upstream: which OAuth app it signs in with (Settings → OAuth apps), the grant,
 * the scopes its calls ask for, the RFC 8707 resource and whose connection its calls use. The client, its secret and
 * the authorization server's endpoints are the app's, never the server's. Also the checks these settings pass before
 * they are saved.
 */
import { getConfig } from '@/lib/core/config';
import { isOAuthUrl } from '@/lib/oauth';
import type { IMcpOAuthConfig, IMcpServer, McpOAuthConnectionMode } from '@/lib/database';
import { McpServerConfigError } from '../errors';

/**
 * The outbound policy of the OAuth calls made for a server's discovery. A person's own server, added in a portal,
 * always gets the private-network block, whatever the deployment's egress settings say, like its MCP calls (its
 * person-owned app does the same for its token calls).
 */
export function mcpOAuthGuardOf(server: Pick<IMcpServer, 'owner'> | null | undefined): { forceBlock: true } | undefined {
  return server?.owner?.kind === 'person' ? { forceBlock: true } : undefined;
}

/** https, or http to this machine outside production (local development and the tests' mock servers). */
export function isAllowedOAuthAddress(value: string | undefined): value is string {
  if (!isOAuthUrl(value)) return false;
  const url = new URL(value);
  if (url.protocol === 'https:') return true;
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  return loopback && getConfig().nodeEnv !== 'production';
}

/** True for a server whose upstream calls carry an OAuth connection's token. */
export function usesMcpOAuth(server: Pick<IMcpServer, 'upstreamAuth'>): boolean {
  return server.upstreamAuth?.type === 'oauth2';
}

const MAX_SCOPES = 50;
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]{1,200}$/; // RFC 6749 3.3 scope-token
const ID = /^[A-Za-z0-9_-]{1,64}$/;

function cleanScopes(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,]+/) : null;
  if (!list) throw new McpServerConfigError('upstreamAuth.oauth.scopes must be a list of scopes');
  const scopes = [...new Set(list.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean))];
  if (scopes.length > MAX_SCOPES || scopes.some((s) => !SCOPE.test(s))) {
    throw new McpServerConfigError('upstreamAuth.oauth.scopes holds an invalid scope');
  }
  return scopes;
}

function optionalAddress(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 2048 || !isAllowedOAuthAddress(value.trim())) {
    throw new McpServerConfigError(`upstreamAuth.oauth.${field} must be an https URL`);
  }
  return value.trim();
}

const CONNECTION_MODES: readonly McpOAuthConnectionMode[] = ['tenant', 'user', 'user_then_tenant'];

/**
 * Whose connection the server's calls use (absent: the deployment's default). Each person's own connection needs a
 * person to sign in, so the authorization code grant; "the person's own, else the shared one" only where the
 * deployment allows it (`MCP_OAUTH_TENANT_FALLBACK`).
 */
function readConnectionMode(value: unknown, grant: IMcpOAuthConfig['grant']): McpOAuthConnectionMode | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !CONNECTION_MODES.includes(value as McpOAuthConnectionMode)) {
    throw new McpServerConfigError('upstreamAuth.oauth.connectionMode must be tenant, user or user_then_tenant');
  }
  const mode = value as McpOAuthConnectionMode;
  if (mode !== 'tenant' && grant !== 'authorization_code') {
    throw new McpServerConfigError('Each person\'s own connection needs the authorization code grant (a person signs in)');
  }
  if (mode === 'user_then_tenant' && !getConfig().mcp.oauth.tenantFallback) {
    throw new McpServerConfigError('The shared connection as a fallback is turned off on this deployment (MCP_OAUTH_TENANT_FALLBACK)');
  }
  return mode;
}

/** The `oauth` block of a body, read: the settings to store, and whether to register a client for the server now. */
export interface McpOAuthConfigInput {
  config: IMcpOAuthConfig;
  /**
   * Register a client with the server's authorization server now (RFC 7591), as an OAuth app of its own; `appId` is
   * then left to the save, which stores the new app's.
   */
  register: boolean;
}

/**
 * The `oauth` block of a body, checked and cleaned (unknown fields dropped, a client or secret in it refused). Either
 * an OAuth app (`appId`) or `register: true`. `oauth2` works for remote MCP servers only; the save checks the app.
 */
export function readMcpOAuthConfigInput(raw: unknown): McpOAuthConfigInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new McpServerConfigError('upstreamAuth.oauth is required for OAuth 2.0');
  }
  const input = raw as Record<string, unknown>;
  // The client lives in an OAuth app: a server never takes one (or its secret) again.
  for (const field of ['clientId', 'clientSecret', 'tokenEndpoint', 'authorizationEndpoint', 'registrationEndpoint']) {
    if (input[field] !== undefined && input[field] !== null && input[field] !== '') {
      throw new McpServerConfigError('The OAuth client is set up as an OAuth app under Settings → OAuth apps; choose the app here');
    }
  }
  const grant = input.grant === 'client_credentials' ? 'client_credentials' : input.grant === undefined || input.grant === 'authorization_code' ? 'authorization_code' : null;
  if (!grant) throw new McpServerConfigError('upstreamAuth.oauth.grant must be authorization_code or client_credentials');
  const register = input.register === true;
  const appId = typeof input.appId === 'string' && input.appId ? input.appId : undefined;
  if (input.appId !== undefined && input.appId !== null && input.appId !== '' && (!appId || !ID.test(appId))) {
    throw new McpServerConfigError('upstreamAuth.oauth.appId is not valid');
  }
  if (register && appId) throw new McpServerConfigError('Choose an OAuth app, or register one for this server: not both');
  if (!register && !appId) throw new McpServerConfigError('Choose the OAuth app this server signs in with, or register one for it');
  const resource = optionalAddress(input.resource, 'resource');
  const config: IMcpOAuthConfig = { grant, ...(appId ? { appId } : {}), ...(resource ? { resource } : {}) };
  const scopes = cleanScopes(input.scopes);
  if (scopes) config.scopes = scopes;
  const connectionMode = readConnectionMode(input.connectionMode, grant);
  if (connectionMode) config.connectionMode = connectionMode;
  return { config, register };
}
