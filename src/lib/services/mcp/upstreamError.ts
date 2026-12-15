import { getConfig } from '@/lib/core/config';
import { maskSecretValues } from '@/lib/services/logRedaction';

/**
 * The text an upstream server supplies (an error it reports, the text of a failed tool result) becomes the message of
 * an `Error` Console throws. That message travels: to the request log, to a caller, to another node (as text only),
 * and it is also what a few Console outcomes are recognised by (`Rate limit reached`, `OAuth sign-in required`,
 * `Blocked by guardrail`, `Tool "..." is disabled`, `Unknown tool`; see `errors.ts` and
 * `database/provider/mcpLogOutcome.ts`). Text that starts a message could therefore pass for one of them.
 *
 * Every message whose text comes from an upstream is made here, so it always starts with `Upstream error: ` (a start no
 * Console outcome has) and the upstream's own words follow. A message Console writes itself keeps its own start.
 */
export const UPSTREAM_ERROR_PREFIX = 'Upstream error: ';

/** What is said when the upstream gave no usable text. */
const NO_TEXT = 'unknown error';

/**
 * `Upstream error: <text>`. Anything that is not text (a JSON-RPC `message` that is an object, a missing one) and a
 * text with nothing in it read as `unknown error`. The text is cut at twice `MCP_ERROR_MESSAGE_MAX_CHARS`: a ceiling
 * for what an upstream may send, not the final limit. The call path masks the credentials it knows and cuts to the
 * limit afterwards (`sanitizeExecutionError`), so a value cannot straddle that cut.
 */
export function upstreamErrorMessage(text: unknown): string {
  const raw = typeof text === 'string' && text.trim() !== '' ? text : NO_TEXT;
  const ceiling = getConfig().mcp.errorMessageMaxChars * 2;
  return `${UPSTREAM_ERROR_PREFIX}${maskSecretValues(raw, [], { maxChars: ceiling })}`;
}
