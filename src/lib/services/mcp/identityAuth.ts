import { createLogger } from '@/lib/core/logger';
import type { IMcpServer, IWorkloadGrantConnectionConfig, McpSourceType } from '@/lib/database';
import { McpServerConfigError } from './errors';
import { CONSOLE_IDENTITY_AUTH_TYPE, consoleIdentityHeaders, ensureConsoleIdentityKey, type ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { WORKLOAD_GRANT_AUTH_TYPE } from '@/lib/iam/workloadGrant';
import { ensureWorkloadGrantKey } from '@/lib/iam/workloadGrantIssuer';
import {
  WorkloadGrantExchangeError,
  forgetWorkloadAccessToken,
  pinWorkloadGrantConnection,
  workloadAccessToken,
} from '@/lib/oauth/workloadGrantClient';
import type { OutboundGuardOptions } from '@/lib/security/outboundFetch';
import { sanitizeExecutionError } from './executionError';

const logger = createLogger('mcp-service');

// ── Console identity (lib/iam/consoleIdentity.ts) ─────────────────────────

/** Remote MCP and OpenAPI servers are the sources with an upstream to send a Console identity token to. */
export function assertConsoleIdentitySource(sourceType: McpSourceType): void {
  if (sourceType !== 'remote' && sourceType !== 'openapi') {
    throw new McpServerConfigError('Cognipeer identity is available for remote MCP and OpenAPI servers only');
  }
}

/** The same sources are the ones with an upstream (and an authorization server) to exchange a workload grant for. */
export function assertWorkloadGrantSource(sourceType: McpSourceType): void {
  if (sourceType !== 'remote' && sourceType !== 'openapi') {
    throw new McpServerConfigError('Workload authorization grants are available for remote MCP and OpenAPI servers only');
  }
}

/**
 * A `workload_grant` upstream's settings as they are stored: its authorization server chosen now (typed, or found in
 * the server's protected resource metadata) and its resource checked against `upstreamUrl`, so no call ever asks the
 * upstream where to fetch a token. Throws `McpServerConfigError` with a message for the person saving.
 */
export async function pinWorkloadGrantSettings(
  upstreamUrl: string | undefined,
  config: IWorkloadGrantConnectionConfig | undefined,
  guard?: OutboundGuardOptions,
): Promise<IWorkloadGrantConnectionConfig> {
  if (!upstreamUrl) throw new McpServerConfigError('Workload authorization grants need the server\'s address');
  try {
    return await pinWorkloadGrantConnection(upstreamUrl, config, guard ? { guard } : {});
  } catch (error) {
    if (error instanceof WorkloadGrantExchangeError) throw new McpServerConfigError(error.message);
    throw error;
  }
}

/** Create the workspace's grant signing key when an administrator turns workload grants on, so its key set is published. */
export async function prepareWorkloadGrantKey(tenantDbName: string): Promise<void> {
  try {
    await ensureWorkloadGrantKey(tenantDbName);
  } catch (error) {
    // The first call creates it otherwise.
    logger.warn('Could not prepare the workload grant signing key', { error });
  }
}

/** Create the workspace's signing key when an administrator turns Console identity on, so its key set is published. */
export async function prepareConsoleIdentityKey(tenantDbName: string): Promise<void> {
  try {
    await ensureConsoleIdentityKey(tenantDbName);
  } catch (error) {
    // The first call creates it otherwise.
    logger.warn('Could not prepare the Console identity signing key', { error });
  }
}

/** The audience of a server's tokens: the remote MCP endpoint, or an OpenAPI server's base URL (one per server, not per operation). */
function consoleIdentityAudienceOf(server: IMcpServer, sourceType: McpSourceType): string | undefined {
  if (sourceType === 'remote') return server.remoteConfig?.url;
  if (sourceType === 'openapi') return server.upstreamBaseUrl;
  return undefined;
}

interface ConsoleIdentityAuth {
  headers: Record<string, string>;
  token: string;
  /** `workload_grant`: an access token an authorization server issued; forgotten when the upstream refuses it. */
  kind?: typeof CONSOLE_IDENTITY_AUTH_TYPE | typeof WORKLOAD_GRANT_AUTH_TYPE;
}

/**
 * The identity header of a call, when the upstream is set up for one: `console_identity` (a token Console signs for
 * the person behind the call) or `workload_grant` (an access token the upstream's authorization server issued for a
 * workload authorization grant Console signed for the agent making the call); `undefined` otherwise. Throws when no
 * token can be had, so such an upstream never receives a call without one.
 */
export async function consoleIdentityAuthFor(input: {
  authType: string | undefined;
  tenantId: string;
  tenantDbName?: string;
  projectId?: string;
  audience: string | undefined;
  identity: ConsoleIdentityCaller | undefined;
  /** For `workload_grant`: the connection's settings (`upstreamAuth.workloadGrant`). */
  workloadGrant?: IWorkloadGrantConnectionConfig;
  /** For `workload_grant`: the outbound guard of the call (discovery and the token request go through it). */
  guard?: OutboundGuardOptions;
}): Promise<ConsoleIdentityAuth | undefined> {
  if (input.audience === undefined) return undefined;
  if (input.authType === WORKLOAD_GRANT_AUTH_TYPE) {
    const projectId = input.identity?.projectId ?? input.projectId;
    const token = await workloadAccessToken({
      tenantId: input.tenantId,
      ...(input.tenantDbName ? { tenantDbName: input.tenantDbName } : {}),
      upstreamUrl: input.audience,
      ...(input.identity?.agentKey ? { agentKey: input.identity.agentKey } : {}),
      ...(projectId ? { projectId } : {}),
      ...(input.workloadGrant ? { config: input.workloadGrant } : {}),
      ...(input.guard ? { guard: input.guard } : {}),
    });
    return { headers: { Authorization: `Bearer ${token}` }, token, kind: WORKLOAD_GRANT_AUTH_TYPE };
  }
  if (input.authType !== CONSOLE_IDENTITY_AUTH_TYPE) return undefined;
  const { headers, token } = await consoleIdentityHeaders({
    tenantId: input.tenantId,
    tenantDbName: input.tenantDbName,
    audience: input.audience,
    caller: input.identity
      ? { ...input.identity, projectId: input.identity.projectId ?? input.projectId }
      : undefined,
  });
  return { headers, token, kind: CONSOLE_IDENTITY_AUTH_TYPE };
}

export function serverConsoleIdentityAuth(
  server: IMcpServer,
  sourceType: McpSourceType,
  identity: ConsoleIdentityCaller | undefined,
): Promise<ConsoleIdentityAuth | undefined> {
  return consoleIdentityAuthFor({
    authType: server.upstreamAuth?.type,
    tenantId: server.tenantId,
    projectId: server.projectId,
    audience: consoleIdentityAudienceOf(server, sourceType),
    identity,
    ...(server.upstreamAuth?.workloadGrant ? { workloadGrant: server.upstreamAuth.workloadGrant } : {}),
    // A server a person added in a portal: its address (and so its authorization server) was never vetted.
    ...(server.owner?.kind === 'person' ? { guard: { forceBlock: true } } : {}),
  });
}

/** Runtime headers with the identity header laid over them: no case variant of its name survives. */
export function withConsoleIdentityHeader(
  runtimeHeaders: Record<string, string> | undefined,
  identityHeaders: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!identityHeaders) return runtimeHeaders;
  const replaced = new Set(Object.keys(identityHeaders).map((name) => name.toLowerCase()));
  const kept = Object.entries(runtimeHeaders ?? {}).filter(([name]) => !replaced.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...identityHeaders };
}

/** An upstream that answered 401: the access token it was sent is no longer good. */
function looksUnauthorized(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, status, statusCode } = error as { code?: unknown; status?: unknown; statusCode?: unknown };
  if (code === 401 || status === 401 || statusCode === 401) return true;
  const message = error instanceof Error ? error.message : '';
  return /\b401\b|unauthori[sz]ed/i.test(message);
}

/**
 * After an upstream refused a call: a workload access token it refused is forgotten, so the next call exchanges a new
 * grant instead of sending the same token until it ends.
 */
export function noteUpstreamIdentityRefusal(identityAuth: ConsoleIdentityAuth | undefined, error: unknown): void {
  if (identityAuth?.kind === WORKLOAD_GRANT_AUTH_TYPE && looksUnauthorized(error)) forgetWorkloadAccessToken(identityAuth.token);
}

/** Run an upstream request; the identity token is masked in whatever it throws (an upstream may echo it). */
export async function withConsoleIdentityScrubbed<T>(
  identityAuth: ConsoleIdentityAuth | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    noteUpstreamIdentityRefusal(identityAuth, error);
    throw identityAuth ? sanitizeExecutionError(error, [identityAuth.token]) : error;
  }
}
