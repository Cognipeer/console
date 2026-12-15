/**
 * Errors raised while validating a tools/call request (unknown tool, bad or
 * missing arguments). Their message is safe to return to any caller, anonymous
 * public callers included. REST surfaces answer them with 400; JSON-RPC
 * surfaces see `McpUnknownToolError` below.
 */
export class McpToolInputError extends Error {
  readonly rpcCode = -32602;

  constructor(message: string) {
    super(message);
    this.name = 'McpToolInputError';
  }
}

export function isMcpToolInputError(error: unknown): error is McpToolInputError {
  return error instanceof McpToolInputError;
}

/**
 * A tools/call naming a tool the server does not advertise. Over JSON-RPC this
 * is the one input error that stays a protocol error (-32602); every other
 * input error is returned as a tool result with `isError: true`, so the model
 * reads the message and can correct its arguments (MCP 2025-11-25, SEP-1303).
 */
export class McpUnknownToolError extends McpToolInputError {
  constructor(message = 'Unknown tool') {
    super(message);
    this.name = 'McpUnknownToolError';
  }
}

export function isMcpUnknownToolError(error: unknown): error is McpUnknownToolError {
  return error instanceof McpUnknownToolError;
}

const RATE_LIMIT_PREFIX = 'Rate limit reached';

/**
 * A call refused by a rate limit an operator set on the server or on the tool (`rateLimits.ts`). It is
 * refused before anything else runs: the upstream is not called. The message is written for the model
 * (and any caller) to read and names no one: REST surfaces answer 429 with `Retry-After`, JSON-RPC
 * surfaces return it as a failed tool result.
 */
export class McpRateLimitedError extends Error {
  readonly retryAfterSeconds: number;
  readonly rule: { max: number; window: 'minute' | 'hour' | 'day'; per: 'all' | 'caller' };
  readonly target: 'server' | 'tool';
  readonly toolName: string;

  constructor(detail: {
    retryAfterSeconds: number;
    rule: { max: number; window: 'minute' | 'hour' | 'day'; per: 'all' | 'caller' };
    /** The rule in words, e.g. `60 calls per minute`. */
    ruleText: string;
    target: 'server' | 'tool';
    toolName: string;
  }) {
    const what = detail.target === 'tool' ? `tool "${detail.toolName.slice(0, 120)}" on this server` : 'this server';
    const seconds = Math.max(1, Math.ceil(detail.retryAfterSeconds));
    super(`${RATE_LIMIT_PREFIX} for ${what} (${detail.ruleText}). Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`);
    this.name = 'McpRateLimitedError';
    this.retryAfterSeconds = seconds;
    this.rule = detail.rule;
    this.target = detail.target;
    this.toolName = detail.toolName;
  }
}

export function isMcpRateLimitedError(error: unknown): error is McpRateLimitedError {
  return error instanceof McpRateLimitedError;
}

/** Also true for the message of one that came back from another node (a routed call carries the text only). */
export function isMcpRateLimitedMessage(message: string): boolean {
  return message.startsWith(`${RATE_LIMIT_PREFIX} for `) && /Try again in \d+ seconds?\.$/.test(message);
}

/**
 * How long to wait, from a rate-limit refusal as an error or as the message of one that came back from
 * another node (null when it is neither).
 */
export function mcpRateLimitRetryAfter(error: unknown): number | null {
  if (isMcpRateLimitedError(error)) return error.retryAfterSeconds;
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!isMcpRateLimitedMessage(message)) return null;
  const seconds = /Try again in (\d+) seconds?\.$/.exec(message);
  return seconds ? Number(seconds[1]) : 1;
}

/**
 * The upstream an MCP server fronts answered with an HTTP error status. The
 * message keeps the upstream's own text for callers that may see it (it is
 * masked and bounded where it is thrown); `status` lets a surface that must not
 * show that text — the public endpoints — report the failure without it.
 */
export class McpUpstreamError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'McpUpstreamError';
  }
}

export function isMcpUpstreamError(error: unknown): error is McpUpstreamError {
  return error instanceof McpUpstreamError;
}

/** Why an OAuth upstream cannot be called for this owner now. */
export type McpOAuthRequiredReason =
  /** Nobody connected it (for this owner). */
  | 'not_connected'
  /** The authorization server no longer takes the grant (revoked, expired refresh token, changed password). */
  | 'needs_reauth'
  /** The server uses each person's own account, and no one is present in this run (trigger, schedule, flow). */
  | 'unattended'
  /** The server uses each person's own account, and this call is not made for a person who can sign in here. */
  | 'no_person'
  /** The server uses each person's own account, and the deployment does not use it from this channel. */
  | 'channel_denied';

export interface McpOAuthRequiredDetail {
  serverId: string;
  serverKey: string;
  serverName: string;
  /** Whose connection is missing: `tenant` (an admin connects it in MCP Hub) or `user` (the person connects their own). */
  ownerType: 'tenant' | 'user';
  reason: McpOAuthRequiredReason;
  scopes?: string[];
}

export const MCP_OAUTH_REQUIRED_CODE = 'auth_required';
const OAUTH_REQUIRED_PREFIX = 'OAuth sign-in required';

/** The wording of each reason; also read back from the message of a call that came back from another node. */
const REASON_TEXT: Record<McpOAuthRequiredReason, string> = {
  not_connected: 'it is not connected',
  needs_reauth: 'the connection expired or was revoked',
  unattended: 'it uses the account of the person it works for, and no one is present in this run',
  no_person: 'it uses the account of the person it works for, and this call is not made for a person who can sign in to Cognipeer',
  channel_denied: 'it uses the account of the person it works for, which cannot be used from this channel',
};
const OWNER_TEXT: Record<McpOAuthRequiredDetail['ownerType'], string> = {
  tenant: 'an administrator can connect it in MCP Hub',
  user: 'connect your account to continue',
};

/**
 * An `oauth2` upstream has no usable connection for the owner of this call. A structured outcome, not a server
 * fault: `code` is `auth_required` and `detail` says which server, whose connection and why, so a surface can offer
 * the sign-in (the console shows "Connect"; an agent turn in front of the person pauses with a "Connect your
 * account" card). The message is safe to show to any caller: it names no secret, no address and no person.
 */
export class McpOAuthRequiredError extends Error {
  readonly code = MCP_OAUTH_REQUIRED_CODE;

  constructor(readonly detail: McpOAuthRequiredDetail) {
    super(`${OAUTH_REQUIRED_PREFIX} for MCP server "${detail.serverName}": ${REASON_TEXT[detail.reason]}; ${OWNER_TEXT[detail.ownerType]}`);
    this.name = 'McpOAuthRequiredError';
  }
}

export function isMcpOAuthRequiredError(error: unknown): error is McpOAuthRequiredError {
  return error instanceof McpOAuthRequiredError;
}

/** Also true for the message of one that came back from another node (a routed call carries the text only). */
export function isMcpOAuthRequiredMessage(message: string): boolean {
  return message.startsWith(OAUTH_REQUIRED_PREFIX);
}

/**
 * Whose connection and why, read back from the message of one that came back from another node (null when the
 * message is not one). The server is the caller's: the message names it only for people to read.
 */
export function mcpOAuthRequiredOfMessage(message: string): Pick<McpOAuthRequiredDetail, 'ownerType' | 'reason'> | null {
  if (!isMcpOAuthRequiredMessage(message)) return null;
  const tail = message.slice(message.lastIndexOf('": ') + 3);
  const reason = (Object.keys(REASON_TEXT) as McpOAuthRequiredReason[]).find((key) => tail.startsWith(`${REASON_TEXT[key]}; `));
  const ownerType = (Object.keys(OWNER_TEXT) as Array<McpOAuthRequiredDetail['ownerType']>).find((key) => tail.endsWith(`; ${OWNER_TEXT[key]}`));
  return reason && ownerType ? { ownerType, reason } : null;
}

/** Settings a server cannot be saved with (an auth type its source does not support). Its message is safe to return. */
export class McpServerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpServerConfigError';
  }
}

export function isMcpServerConfigError(error: unknown): error is McpServerConfigError {
  return error instanceof McpServerConfigError;
}

/**
 * The server was saved by someone else while this request worked on what it had read (it awaited an upstream):
 * nothing was saved. Answered 409 `server_changed`; the message is safe to show.
 */
export class McpServerChangedError extends McpServerConfigError {
  readonly code = 'server_changed';
  constructor(message = 'The MCP server was changed while this request was working on it, and nothing was saved. Load it again and retry.') {
    super(message);
    this.name = 'McpServerChangedError';
  }
}

export function isMcpServerChangedError(error: unknown): error is McpServerChangedError {
  return error instanceof McpServerChangedError;
}
