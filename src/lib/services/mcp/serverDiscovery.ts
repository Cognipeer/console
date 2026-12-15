import { createLogger } from '@/lib/core/logger';
import { getDatabase } from '@/lib/database';
import type { IMcpServer } from '@/lib/database';
import { capDiscoveredTools, type McpDiscovery } from './discovery';
import { openAuthConfig } from './secretVault';
import { remoteDiscover } from './remoteMcpClient';
import { type ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { stdioDiscover } from './stdioRunner';
import { requireInternalMcpProvider } from './internal/registry';
import { serverConsoleIdentityAuth, withConsoleIdentityScrubbed } from './identityAuth';
import { parseOpenApiSpec } from './openApiSpec';
import { ensureSandboxInstance, resolveSandboxRunner } from './sandboxHost';
import { resolveSourceType } from './serverView';
import { usesMcpOAuth } from './oauth/config';
import { mcpOAuthAuthProvider } from './oauth/resolver';
import { mcpOAuthHubOwnerOf } from './oauth/owner';

const logger = createLogger('mcp-discovery');

/**
 * What an upstream (remote, stdio or sandbox) listed, held to the limits on tools and bytes (discovery.ts). The same
 * tools pass again without change; a note that the list was cut short rides along on the result.
 */
function withinDiscoveryLimits(server: IMcpServer, discovery: McpDiscovery): McpDiscovery {
  const { tools, truncation } = capDiscoveredTools(discovery.tools);
  const truncated = discovery.discoveryTruncated ?? truncation;
  if (truncation && !discovery.discoveryTruncated) {
    logger.warn('MCP tool list cut short', {
      tenantId: server.tenantId,
      serverId: server._id ? String(server._id) : undefined,
      serverKey: server.key,
      reason: truncation.reason,
      limit: truncation.limit,
      kept: truncation.kept,
    });
  }
  return { ...discovery, tools, ...(truncated ? { discoveryTruncated: truncated } : {}) };
}

// ── Source-specific discovery ────────────────────────────────────────────

/**
 * Discover the tool list (and the instructions, where the source reports
 * them) for a server config. For 'stdio' + 'sandbox' the sandbox must already
 * be provisioned (pass the ensured base URL).
 */
export async function discoverToolsForServer(server: IMcpServer, identity?: ConsoleIdentityCaller): Promise<McpDiscovery> {
  const sourceType = resolveSourceType(server);

  if (sourceType === 'openapi') {
    if (!server.openApiSpec) throw new Error('Server has no OpenAPI spec');
    return { tools: parseOpenApiSpec(server.openApiSpec).tools };
  }

  if (sourceType === 'remote') {
    if (!server.remoteConfig?.url) throw new Error('Server has no remote MCP URL');
    const identityAuth = await serverConsoleIdentityAuth(server, sourceType, identity);
    // OAuth: discovery is MCP Hub work, done with the connection of the person doing it (the shared one on a
    // `tenant` server, else their own).
    let authProvider: ReturnType<typeof mcpOAuthAuthProvider> | undefined;
    if (usesMcpOAuth(server)) {
      const { owner, fallback } = mcpOAuthHubOwnerOf(server, identity?.userId);
      authProvider = mcpOAuthAuthProvider(server, owner, fallback ? { fallback } : {});
    }
    const discovered = await withConsoleIdentityScrubbed(identityAuth, () => remoteDiscover({
      url: server.remoteConfig!.url,
      transport: server.remoteConfig!.transport,
      auth: openAuthConfig(server.upstreamAuth),
      ...(identityAuth ? { extraHeaders: identityAuth.headers } : {}),
      ...(authProvider ? { authProvider } : {}),
      // A server a person added in a portal: its address was never vetted by the workspace.
      ...(server.owner?.kind === 'person' ? { forceBlock: true } : {}),
    }));
    return withinDiscoveryLimits(server, discovered);
  }

  if (sourceType === 'internal') {
    const internal = (server.metadata as Record<string, unknown> | undefined)?.internal as
      | { provider?: string; instanceKey?: string; config?: Record<string, unknown> }
      | undefined;
    if (!internal?.provider || !internal.instanceKey) {
      throw new Error(`MCP server "${server.name}" has no internal provider configured`);
    }
    const provider = requireInternalMcpProvider(internal.provider);
    const db = await getDatabase();
    const tenant = await db.findTenantById(server.tenantId);
    if (!tenant?.dbName) {
      throw new Error('Could not resolve tenant database for internal MCP execution');
    }
    const built = await provider.buildTools(
      { tenantDbName: tenant.dbName, tenantId: server.tenantId, projectId: server.projectId },
      internal.instanceKey,
      internal.config ?? {},
    );
    return { tools: built.tools, instructions: built.instructions ?? null };
  }

  // stdio
  const config = server.stdioConfig;
  if (!config?.packageName) throw new Error('Server has no stdio package configured');

  if (config.executionMode === 'sandbox') {
    const { runner, ref, runnerConfig } = await resolveSandboxRunner(server);
    await ensureSandboxInstance(server, runner, ref, runnerConfig);
    // The sandbox bridge reports tools only; instructions stay as they are.
    return withinDiscoveryLimits(server, { tools: await runner.listTools(ref, runnerConfig) });
  }

  return withinDiscoveryLimits(server, await stdioDiscover(config, { tenantId: server.tenantId }));
}
