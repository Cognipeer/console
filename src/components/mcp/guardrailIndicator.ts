/**
 * What the MCP screens say about the guardrail that checks a server's tool calls. The monitor reads it per server from
 * the snapshot (`guardrail` of each entry); the server's detail view works it out from the binding it holds and the
 * guardrails it listed. Both use these rules so the two agree.
 */

import type { McpServerGuardrailStatus } from '@/lib/services/mcp/monitor';
import { DEFAULT_RESULT_CHECK_GUARDRAIL_KEY, DEFAULT_TOOL_GUARDRAIL_KEY } from './mcpGuardrailOptions';

/** The monitor's per-server guardrail status: the monitor service's own type, so the two cannot drift. */
export type McpGuardrailStatus = McpServerGuardrailStatus;

/**
 * - `none`: no guardrail checks the calls ("No guardrail");
 * - `missing`: bound to a guardrail that no longer exists, so the calls are not checked ("Guardrail missing");
 * - `default`: the default result check a new server starts with: it records findings and never blocks;
 * - `monitor`: checked, but a binding saved before a guardrail could be selected only logs (never blocks);
 * - `checked`: bound to a guardrail that exists.
 */
export type GuardrailIndicator = 'none' | 'missing' | 'default' | 'monitor' | 'checked';

/**
 * A server answered by an older API has no status at all: nothing is claimed then (`undefined`), neither "no
 * guardrail" nor "missing".
 */
export function guardrailIndicatorOf(status: McpGuardrailStatus | undefined): GuardrailIndicator | undefined {
  if (!status || typeof status.bound !== 'boolean') return undefined;
  if (!status.bound) return 'none';
  if (!status.resolved) return 'missing';
  if (status.mode === 'monitor' && status.key === DEFAULT_RESULT_CHECK_GUARDRAIL_KEY) return 'default';
  return status.mode === 'monitor' ? 'monitor' : 'checked';
}

/**
 * Does a binding that names `key` look dangling? The server's own answer decides when it has one (`resolved`: the key looked
 * up project first, then tenant-wide, as the hook does): only a key that no guardrail holds is missing. Without an answer
 * (an older API, or a key changed on the page since it was read) the screen can only compare with the guardrails it listed,
 * which are the project's own: the two tenant defaults (tenant-wide) are never in that list, so they never look missing
 * from it (the default tool guardrail is created on first use, so it is never called missing at all), and an empty list
 * may be a failed read.
 */
export function guardrailBindingLooksMissing({
  key,
  known,
  resolved,
}: {
  key: string | null;
  known: readonly string[];
  resolved?: boolean | null;
}): boolean {
  if (!key || key === DEFAULT_TOOL_GUARDRAIL_KEY) return false;
  if (typeof resolved === 'boolean') return !resolved;
  if (key === DEFAULT_RESULT_CHECK_GUARDRAIL_KEY) return false;
  if (known.length === 0) return false;
  return !known.includes(key);
}
