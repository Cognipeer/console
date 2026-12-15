/**
 * An `oauth2` MCP server's OAuth settings as they are saved: the OAuth app it signs in with must be one this server
 * may use (its kind of use, its project, its address among the app's hosts, its scopes within the app's), checked
 * when saved and again on every call; or a client is registered for it now (RFC 7591) as an automatic app of its own.
 * An automatic app goes when the last server using it does.
 */
import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope, type DatabaseProvider, type IMcpOAuthConfig, type IMcpServer, type IOAuthApp } from '@/lib/database';
import {
  appUsable,
  assertAppAllows,
  isOAuthAppError,
  isOAuthUseError,
  providerOf,
  registerDynamicOAuthApp,
  removeDynamicOAuthApp,
  syncDeploymentApps,
  type OAuthActor,
} from '@/lib/services/oauth';
import { McpServerConfigError } from '../errors';
import type { McpAuditContext } from '../types';
import type { McpOAuthConfigInput } from './config';
import { mcpOAuthGuardOf } from './config';
import { discoverMcpOAuth } from './discovery';
import { mcpOAuthConsumerOf } from './resolver';

const logger = createLogger('mcp-oauth');

/** The server as its OAuth settings need it. */
export type McpOAuthSettingsTarget = Pick<IMcpServer, 'name' | 'projectId' | 'owner'> & { url: string };

export interface McpOAuthSettingsActor {
  tenantId: string;
  tenantDbName: string;
  userId: string;
  audit?: McpAuditContext;
}

const oauthActorOf = (actor: McpOAuthSettingsActor): OAuthActor => ({
  tenantId: actor.tenantId,
  tenantDbName: actor.tenantDbName,
  userId: actor.userId,
  ...(actor.audit?.ipAddress ? { ipAddress: actor.audit.ipAddress } : {}),
  ...(actor.audit?.userAgent ? { userAgent: actor.audit.userAgent } : {}),
});

/**
 * Whether `server` may sign in with `app`: a workspace app for a workspace server; for a person's own server their own
 * app, or a workspace app opened to the servers people add (`personal`). Then what the app allows (registry checks).
 */
function assertServerMayUse(app: IOAuthApp | null, server: McpOAuthSettingsTarget, config: IMcpOAuthConfig): asserts app is IOAuthApp {
  const person = server.owner?.kind === 'person' ? server.owner.userId : null;
  if (!app || (app.owner && app.owner.userId !== person)) throw new McpServerConfigError('The OAuth app was not found');
  if (!app.grants.includes(config.grant)) {
    throw new McpServerConfigError(`The OAuth app ${app.name} does not offer the ${config.grant === 'client_credentials' ? 'client credentials' : 'sign-in'} grant`);
  }
  try {
    assertAppAllows(app, {
      consumer: mcpOAuthConsumerOf(server),
      ...(server.projectId ? { projectId: server.projectId } : {}),
      scopes: config.scopes ?? [],
      target: server.url,
    });
  } catch (error) {
    throw isOAuthUseError(error) ? new McpServerConfigError(error.message) : error;
  }
}

/**
 * The settings to store for `server`: with the chosen app (checked), or with a client registered for it now. The
 * discovered resource and scopes fill what the input left out.
 */
export async function settleMcpOAuthSettings(
  db: DatabaseProvider,
  actor: McpOAuthSettingsActor,
  server: McpOAuthSettingsTarget,
  input: McpOAuthConfigInput,
): Promise<IMcpOAuthConfig> {
  const config: IMcpOAuthConfig = { ...input.config };
  if (input.register) {
    const found = await discoverMcpOAuth(server.url, { guard: mcpOAuthGuardOf(server) });
    if (!found.registrationEndpoint) {
      throw new McpServerConfigError('The authorization server does not offer dynamic registration; add an OAuth app for it under Settings → OAuth apps and choose it');
    }
    const person = server.owner?.kind === 'person' ? server.owner.userId : null;
    let app: IOAuthApp;
    try {
      app = await registerDynamicOAuthApp(db, oauthActorOf(actor), {
        name: server.name,
        issuer: found.issuer,
        ...(found.authorizationEndpoint ? { authorizationEndpoint: found.authorizationEndpoint } : {}),
        tokenEndpoint: found.tokenEndpoint,
        ...(found.revocationEndpoint ? { revocationEndpoint: found.revocationEndpoint } : {}),
        registrationEndpoint: found.registrationEndpoint,
        grant: config.grant,
        ...(config.scopes ?? found.scopes ? { scopes: config.scopes ?? found.scopes } : {}),
        ...(found.clientAuth ? { clientAuth: found.clientAuth } : {}),
        resourceUrl: server.url,
        usage: { consumers: [person ? 'personal' : 'mcp'], projects: server.projectId ? [server.projectId] : 'all' },
        ...(person ? { owner: { kind: 'person' as const, userId: person } } : {}),
      });
    } catch (error) {
      throw isOAuthAppError(error) ? new McpServerConfigError(error.message) : error;
    }
    config.appId = String(app._id);
    if (!config.resource && found.resource) config.resource = found.resource;
    if (!config.scopes?.length && found.scopes?.length) config.scopes = found.scopes;
    return config;
  }
  assertServerMayUse(config.appId ? await db.findOAuthAppById(config.appId) : null, server, config);
  return config;
}

/** A workspace OAuth app an MCP server may sign in with, as the server's editor picks it (nothing secret). */
export interface McpOAuthAppChoice {
  id: string;
  name: string;
  providerName: string;
  registration: IOAuthApp['registration'];
  grants: IOAuthApp['grants'];
  allowedHosts: string[];
  allowedScopes: string[] | null;
}

/**
 * The apps the MCP servers of `projectId` may use: the workspace's usable apps (the deployment's included) open to MCP
 * Hub and to that project.
 * Whether one fits a server's address and scopes is checked when the server is saved.
 */
export async function listMcpOAuthAppChoices(tenant: { tenantDbName: string; tenantId: string }, projectId: string): Promise<McpOAuthAppChoice[]> {
  return runWithTenantScope(tenant.tenantDbName, async (db) => {
    await syncDeploymentApps(db, tenant.tenantId);
    return (await db.listOAuthApps())
      .filter((app) => !app.owner
        && appUsable(app)
        && app.usage.consumers.includes('mcp')
        && (app.usage.projects === 'all' || app.usage.projects.includes(projectId)))
      .map((app) => ({
        id: String(app._id),
        name: app.name,
        providerName: providerOf(app).name,
        registration: app.registration,
        grants: app.grants,
        allowedHosts: app.allowedHosts,
        allowedScopes: app.allowedScopes,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  });
}

/**
 * An automatic app (registered for a server) that no server names any more goes, with its connections (revoked where
 * offered). Called after a server stopped using `appId` (deleted, or switched to another app). Never throws.
 */
export async function releaseMcpOAuthApp(db: DatabaseProvider, actor: McpOAuthSettingsActor, appId: string | undefined): Promise<void> {
  if (!appId) return;
  try {
    const app = await db.findOAuthAppById(appId);
    if (!app || app.registration !== 'dynamic') return;
    const servers = await db.listMcpServers();
    if (servers.some((server) => server.upstreamAuth?.type === 'oauth2' && server.upstreamAuth.oauth?.appId === appId)) return;
    await removeDynamicOAuthApp(db, oauthActorOf(actor), appId);
  } catch (error) {
    logger.warn('Could not remove an automatic OAuth app nothing uses', { error: error instanceof Error ? error.message : String(error) });
  }
}
