import { isMcpOAuthRequiredMessage } from './errors';
import { mcpMessageOutcomeOf, type McpLogOutcome } from '@/lib/database/provider/mcpLogOutcome';

export type { McpLogOutcome } from '@/lib/database/provider/mcpLogOutcome';
export { MCP_LOG_OUTCOMES, isMcpLogOutcome } from '@/lib/database/provider/mcpLogOutcome';

/**
 * What a request-log row was: the call worked (`success`), a guardrail blocked it (`blocked`), the rate limit
 * refused it (`rate_limited`), the caller has to sign in to the upstream (`auth_required`), the tool is not
 * callable (`not_allowed`: disabled, awaiting review, unknown) or it failed (`error`). The same rules drive the
 * `outcome` filter of the logs route (see database/provider/mcpLogOutcome.ts).
 */
export function classifyMcpLogOutcome(row: { status?: string; errorMessage?: string | null }): McpLogOutcome {
  if (row.status !== 'error') return 'success';
  const message = row.errorMessage ?? '';
  if (isMcpOAuthRequiredMessage(message)) return 'auth_required';
  return mcpMessageOutcomeOf(message) ?? 'error';
}

export const MCP_LOG_OUTCOME_LABELS: Record<McpLogOutcome, string> = {
  success: 'Success',
  error: 'Error',
  blocked: 'Blocked',
  rate_limited: 'Rate limited',
  auth_required: 'Sign-in required',
  not_allowed: 'Not allowed',
};
