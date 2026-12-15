/**
 * Whose OAuth connection an MCP call uses: decided from the server's connection mode and the VERIFIED identity of
 * the call (`ConsoleIdentityCaller`, built by the run from its session, token or trigger), never from anything a
 * request body, the model or a page supplies.
 *
 * - `tenant`: one shared connection an administrator connects in MCP Hub; every caller uses it.
 * - `user`: each person's own connection. In front of the person (portal, console chat, playground) a missing one
 *   pauses the agent turn with a "Connect your account" card; where nobody can be asked (a channel, the API, an MCP
 *   client) the person's own connection is used when they have one (`MCP_OAUTH_PERSON_CHANNELS`); a run with no one
 *   present (trigger, schedule, flow) is refused (`MCP_OAUTH_UNATTENDED_RUNS`) - nobody's account is borrowed.
 * - `user_then_tenant` (only with `MCP_OAUTH_TENANT_FALLBACK`): the person's own connection, else the shared one.
 *   The shared one stands in only when the person has NO connection: a broken one asks them to sign in again.
 *
 * Seam (not built): a token exchange for the person (OAuth 2.0 token exchange / an IdP on-behalf-of flow) would be
 * one more decision here, next to `connection`, that the resolver turns into a token without a stored connection.
 */
import { getConfig, type AppConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import { getDatabase, runWithTenantScope, type IMcpServer, type McpOAuthConnectionMode } from '@/lib/database';
import { sendEmail } from '@/lib/email/mailer';
import { getMcpConnectLinkResolver } from '@/enterprise/mcp-connect-links';
import { isPersonId, type ConsoleIdentityCaller, type ConsoleIdentitySource } from '@/lib/iam/consoleIdentity';
import { McpOAuthRequiredError, type McpOAuthRequiredReason } from '../errors';

const logger = createLogger('mcp-oauth');

/** Whose connection a call uses. */
export interface McpOAuthOwner {
  ownerType: 'tenant' | 'user';
  ownerId: string;
}

type OAuthPolicy = AppConfig['mcp']['oauth'];

/** Sources whose person is in front of a screen that can show the "Connect your account" card. */
const INTERACTIVE_SOURCES: ReadonlySet<ConsoleIdentitySource> = new Set(['portal', 'playground', 'console']);
/** Sources that carry a verified person who cannot be asked to sign in from there. */
const PERSON_CHANNEL_SOURCES: ReadonlySet<ConsoleIdentitySource> = new Set(['messaging', 'api', 'mcp', 'a2a', 'realtime']);

/** The connection mode a server's calls follow, after the deployment's policy (default, fallback switch). */
export function mcpOAuthConnectionModeOf(
  server: Pick<IMcpServer, 'upstreamAuth'>,
  policy: OAuthPolicy = getConfig().mcp.oauth,
): McpOAuthConnectionMode {
  const oauth = server.upstreamAuth?.oauth;
  // A client-credentials client acts as itself: there is no person to sign in.
  if (oauth?.grant === 'client_credentials') return 'tenant';
  const mode = oauth?.connectionMode ?? policy.defaultConnectionMode;
  if (mode === 'user_then_tenant' && !policy.tenantFallback) return 'user';
  return mode;
}

/** True when the person behind this call can be shown the "Connect your account" card (and resume after it). */
export function mcpOAuthCanAsk(identity: ConsoleIdentityCaller | undefined): boolean {
  return Boolean(identity?.source && INTERACTIVE_SOURCES.has(identity.source) && isPersonId(identity.userId));
}

export type McpOAuthOwnerDecision =
  /** Use `owner`'s connection; `fallback`: the shared one, used when `owner` has no connection at all. */
  | { kind: 'connection'; owner: McpOAuthOwner; fallback?: McpOAuthOwner }
  /** No connection may be used for this call. `userId`: the person it was for, when there is one (to tell them). */
  | { kind: 'refused'; reason: McpOAuthRefusal; userId?: string };

/** Why a call may use no connection at all. */
export type McpOAuthRefusal = Extract<McpOAuthRequiredReason, 'unattended' | 'channel_denied' | 'no_person'>;

/** The decision for a call to `server` made for `identity` (see the file comment). */
export function decideMcpOAuthOwner(
  server: Pick<IMcpServer, 'tenantId' | 'upstreamAuth'>,
  identity: ConsoleIdentityCaller | undefined,
  policy: OAuthPolicy = getConfig().mcp.oauth,
): McpOAuthOwnerDecision {
  const tenant: McpOAuthOwner = { ownerType: 'tenant', ownerId: server.tenantId };
  const mode = mcpOAuthConnectionModeOf(server, policy);
  if (mode === 'tenant') return { kind: 'connection', owner: tenant };

  const person = isPersonId(identity?.userId) ? identity!.userId! : undefined;
  const fallback = mode === 'user_then_tenant' ? tenant : undefined;
  const own = (userId: string): McpOAuthOwnerDecision => ({
    kind: 'connection',
    owner: { ownerType: 'user', ownerId: userId },
    ...(fallback ? { fallback } : {}),
  });
  const refuse = (reason: McpOAuthRefusal): McpOAuthOwnerDecision =>
    fallback ? { kind: 'connection', owner: fallback } : { kind: 'refused', reason, ...(person ? { userId: person } : {}) };

  const source = identity?.source;
  if (source && INTERACTIVE_SOURCES.has(source)) return person ? own(person) : refuse('no_person');
  if (source && PERSON_CHANNEL_SOURCES.has(source)) {
    if (!person) return refuse('no_person');
    return policy.personChannels === 'own' ? own(person) : refuse('channel_denied');
  }
  // A trigger (its person is the one accountable for it), a flow, a schedule, background work, or no caller at all.
  if (person && source === 'trigger' && policy.unattendedRuns === 'accountable_user') return own(person);
  return refuse('unattended');
}

/**
 * The owner a person managing the server acts as in MCP Hub (connect, test, list the tools): the shared connection
 * on a `tenant` server, else their own (with the shared one as the fallback where the mode has one).
 */
export function mcpOAuthHubOwnerOf(
  server: Pick<IMcpServer, 'tenantId' | 'upstreamAuth'>,
  userId: string | undefined,
  policy: OAuthPolicy = getConfig().mcp.oauth,
): { owner: McpOAuthOwner; fallback?: McpOAuthOwner } {
  const tenant: McpOAuthOwner = { ownerType: 'tenant', ownerId: server.tenantId };
  const mode = mcpOAuthConnectionModeOf(server, policy);
  if (mode === 'tenant' || !isPersonId(userId)) return { owner: tenant };
  return { owner: { ownerType: 'user', ownerId: userId }, ...(mode === 'user_then_tenant' ? { fallback: tenant } : {}) };
}

/** The refusal of a `refused` decision, as the call's error. */
export function refusalError(
  server: Pick<IMcpServer, '_id' | 'key' | 'name'>,
  decision: Extract<McpOAuthOwnerDecision, { kind: 'refused' }>,
): McpOAuthRequiredError {
  return new McpOAuthRequiredError({
    serverId: String(server._id ?? ''),
    serverKey: server.key,
    serverName: server.name,
    ownerType: 'user',
    reason: decision.reason,
  });
}

// ── Telling the person ────────────────────────────────────────────────

/**
 * Where a person connects their own account to a server: "My connections" on this deployment, opened for the
 * person signed in there (the sign-in is started from that session, never from this link: it carries no state).
 */
export function mcpOAuthConnectUrl(serverId: string): string {
  const base = getConfig().app.url.replace(/\/+$/, '');
  return `${base}/dashboard/account/connections?server=${encodeURIComponent(serverId)}`;
}

/**
 * Where THIS person connects their own account to a server: a portal page of theirs when the deployment knows one
 * (the enterprise Portals module, through the `@/enterprise/mcp-connect-links` seam: a person who only uses a portal
 * never sees the Console), else "My connections" on the Console. Never throws.
 */
export async function mcpOAuthConnectUrlFor(input: { tenantId: string; tenantDbName: string; userId?: string; serverId: string }): Promise<string> {
  const resolver = getMcpConnectLinkResolver();
  if (resolver && input.userId) {
    try {
      const url = await resolver({ tenantId: input.tenantId, tenantDbName: input.tenantDbName, userId: input.userId, serverId: input.serverId });
      if (url) return url;
    } catch (error) {
      logger.warn('Could not find a portal to connect the MCP account in; using the Console page', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return mcpOAuthConnectUrl(input.serverId);
}

const NOTIFY_EVERY_MS = 24 * 60 * 60_000;
/** Scheduler-claim key of the daily notice (the claims table has its own retention sweep). */
const NOTICE_CLAIM_PREFIX = 'mcp-oauth-notice:';
const NOTIFIED_MAX = 5_000;
/**
 * A cache in front of the claim: who this node already knows was told (or lost the claim for) in the last day, so a
 * run that repeats does not ask the database. What decides who sends is the claim in the tenant database.
 */
const notified = new Map<string, number>();

function remember(key: string, at: number): boolean {
  const last = notified.get(key);
  if (last !== undefined && at - last < NOTIFY_EVERY_MS) return false;
  notified.delete(key);
  notified.set(key, at);
  while (notified.size > NOTIFIED_MAX) {
    const oldest = notified.keys().next().value;
    if (oldest === undefined) break;
    notified.delete(oldest);
  }
  return true;
}

/** Test seam: forget who was told. */
export function resetMcpOAuthNotifications(): void {
  notified.clear();
}

/**
 * A call needed a person's own connection where the person could not be asked for it (a channel, a trigger): tell
 * them by e-mail where to connect, at most once a day per server. Fire and forget; never throws. Nothing is sent
 * for a call in front of the person (the card asks them), for a shared connection (an administrator's job) or
 * when the deployment turned it off.
 */
export function noteMcpOAuthRequired(
  server: Pick<IMcpServer, '_id' | 'tenantId' | 'key' | 'name'>,
  identity: ConsoleIdentityCaller | undefined,
  error: McpOAuthRequiredError,
  policy: OAuthPolicy = getConfig().mcp.oauth,
): void {
  if (!policy.notifyRefused || error.detail.ownerType !== 'user') return;
  // In front of the person the card asks; an MCP client gets the link in the tool result itself.
  if (mcpOAuthCanAsk(identity) || identity?.source === 'mcp') return;
  const userId = isPersonId(identity?.userId) ? identity!.userId! : undefined;
  if (!userId) return;
  const serverRef = String(server._id ?? server.key);
  const cacheKey = `${server.tenantId}:${serverRef}:${userId}`;
  if (!remember(cacheKey, Date.now())) return;
  void (async () => {
    // Fire and forget runs outside the request's tenant scope: read the person in the server's own tenant.
    const tenant = await (await getDatabase()).findTenantById(server.tenantId);
    if (!tenant?.dbName) return;
    const user = await runWithTenantScope(tenant.dbName, (db) => db.findUserById(userId));
    if (!user?.email || String(user.tenantId) !== String(server.tenantId) || user.status === 'disabled') return;
    // One claim a day per (server, person) in the tenant's database: of all the nodes that get here, one sends. A
    // claim that is taken stays taken when the send fails (no second try before the day is over).
    const now = new Date();
    const claimed = await runWithTenantScope(tenant.dbName, (db) =>
      db.claimSchedulerLease(`${NOTICE_CLAIM_PREFIX}${serverRef}:${userId}`, now, new Date(now.getTime() + NOTIFY_EVERY_MS)),
    ).catch((error: unknown) => {
      // Not decided: let the next run ask again.
      notified.delete(cacheKey);
      throw error;
    });
    if (!claimed) return;
    await sendEmail(user.email, 'mcp-oauth-connect', {
      name: user.name || user.email,
      serverName: server.name,
      agentKey: identity?.agentKey ?? '',
      unattended: error.detail.reason === 'unattended',
      connectUrl: await mcpOAuthConnectUrlFor({ tenantId: String(server.tenantId), tenantDbName: tenant.dbName, userId, serverId: String(server._id ?? '') }),
    });
    logger.info('Told a person to connect their MCP account', { serverKey: server.key, reason: error.detail.reason });
  })().catch((cause: unknown) => {
    logger.warn('Could not tell the person to connect their MCP account', {
      serverKey: server.key,
      error: cause instanceof Error ? cause.message : String(cause),
    });
  });
}
