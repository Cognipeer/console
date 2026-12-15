/**
 * Counting the rate limits of an MCP server: the operator's own rules, or, for a server that has none, the platform
 * default (`MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE`). The shape of the rules is in `rateLimitRules.ts`.
 *
 * Counters are the shared ones (`sharedRateCounter.ts`): in memory on each node,
 * plus Redis when RATE_LIMIT_PROVIDER=redis, which is the only way a limit holds
 * across replicas. Counter keys are built from stored ids (tenant, server `_id`,
 * real tool name), never from a URL or slug.
 */
import type { IMcpServer } from '@/lib/database';
import { getConfig } from '@/lib/core/config';
import { checkSharedRateLimit } from '@/lib/services/auth/sharedRateCounter';
import { McpRateLimitedError } from './errors';
import { clientAddressBucket } from './publicGuard';
import {
  MCP_RATE_LIMIT_WINDOW_SECONDS,
  applicableRateLimits,
  describeRateLimitRule,
  getMcpRateLimits,
  type ApplicableRateLimit,
  type McpRateLimitRule,
} from './rateLimitRules';

/** Where the limits of a server are counted: across nodes only with the shared (Redis) counter. */
export function mcpRateLimitCounting(): 'cluster' | 'node' {
  return getConfig().rateLimit.provider === 'redis' ? 'cluster' : 'node';
}

export interface RateLimitCallerInfo {
  userId?: string;
  tokenId?: string;
  clientIp?: string;
  agentKey?: string;
}

/** Who a `per: 'caller'` rule counts: the person, else the API token, else the client address, else the agent. */
export function rateLimitCallerKey(info: RateLimitCallerInfo): string {
  if (info.userId) return `user:${info.userId}`;
  if (info.tokenId) return `token:${info.tokenId}`;
  const address = info.clientIp?.trim();
  if (address) return `ip:${clientAddressBucket(address)}`;
  if (info.agentKey) return `agent:${info.agentKey}`;
  return 'unknown';
}

export interface RateLimitCounterInput {
  tenantId: string;
  serverId: string;
  /** The real tool name for a tool's rule; ignored for the server's. */
  toolName?: string;
  target: 'server' | 'tool';
  rule: McpRateLimitRule;
  callerKey: string;
}

/** The counter of a rule: stored ids only, and the caller only for a `per: 'caller'` rule. */
export function rateLimitCounterKey(input: RateLimitCounterInput): string {
  const scope = input.target === 'tool' ? `tool:${encodeURIComponent(input.toolName ?? '')}` : 'server';
  const caller = input.rule.per === 'caller' ? encodeURIComponent(input.callerKey) : '*';
  return `mcp-limit:${input.tenantId}:${input.serverId}:${scope}:${input.rule.window}:${input.rule.per}:${caller}`;
}

/**
 * The platform default rule: calls per caller and server per minute, for a server that has no rules of its own
 * (`MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE`). Null when the default is switched off (0).
 */
export function defaultMcpCallRateLimit(): McpRateLimitRule | null {
  const max = getConfig().mcp.defaultCallRateLimitPerMinute;
  return max > 0 ? { max, window: 'minute', per: 'caller' } : null;
}

/**
 * The rules a call to `realToolName` is held to. A server with rules of its own (on the server or on any tool) is
 * held to those only; one without any is held to the platform default. A composite server has no rules of its own to
 * default: the call is counted again at its member, which is where the default (or the member's own rules) apply.
 */
function rulesForCall(
  server: Pick<IMcpServer, 'metadata'> & Partial<Pick<IMcpServer, 'sourceType'>>,
  realToolName: string,
): ApplicableRateLimit[] {
  const own = getMcpRateLimits(server);
  if (own) return applicableRateLimits(own, realToolName);
  if (server.sourceType === 'composite') return [];
  const fallback = defaultMcpCallRateLimit();
  return fallback ? [{ target: 'server', rule: fallback }] : [];
}

/**
 * Hold a call to the limits that apply to it, counting it. Throws `McpRateLimitedError` for the first rule
 * that refuses (the call is then not made). A call that passes a rule has used that rule's budget even if a
 * later rule refuses it.
 */
export async function enforceMcpRateLimits(
  server: Pick<IMcpServer, 'tenantId' | '_id' | 'metadata'> & Partial<Pick<IMcpServer, 'sourceType'>>,
  realToolName: string,
  caller: RateLimitCallerInfo,
): Promise<void> {
  const applicable = rulesForCall(server, realToolName);
  if (!applicable.length || server._id === undefined || server._id === null) return;
  const callerKey = rateLimitCallerKey(caller);
  for (const { target, rule } of applicable) {
    const key = rateLimitCounterKey({
      tenantId: server.tenantId,
      serverId: String(server._id),
      toolName: realToolName,
      target,
      rule,
      callerKey,
    });
    const decision = await checkSharedRateLimit(key, {
      maxAttempts: rule.max,
      windowSeconds: MCP_RATE_LIMIT_WINDOW_SECONDS[rule.window],
    });
    if (!decision.allowed) {
      throw new McpRateLimitedError({
        retryAfterSeconds: Math.max(1, decision.retryAfterSeconds),
        rule,
        ruleText: describeRateLimitRule(rule),
        target,
        toolName: realToolName,
      });
    }
  }
}
