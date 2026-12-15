/**
 * What a request-log row's outcome is, in terms every database provider can query. The row stores only `status`
 * (`success` | `error`); a refusal is told apart by the start of its error message. The matching rules live here once:
 * `classifyMcpLogOutcome` (services/mcp/logOutcome.ts) reads them for one row, the providers turn them into a
 * Mongo regex / a SQL `LIKE`, so a filter and a badge agree.
 *
 * A leaf module: no imports, so a provider can load it without pulling in services.
 */

export const MCP_LOG_OUTCOMES = [
  'success',
  'error',
  'blocked',
  'rate_limited',
  'auth_required',
  'not_allowed',
] as const;

export type McpLogOutcome = (typeof MCP_LOG_OUTCOMES)[number];

/** The outcomes told apart by the error message. */
export type McpLogMessageOutcome = Exclude<McpLogOutcome, 'success' | 'error'>;

/**
 * A message matches a rule when it starts with the first segment and then holds the others in order. Keep
 * `auth_required` equal to the message `isMcpOAuthRequiredMessage` tests (a unit test pins it) and `not_allowed`
 * equal to the policy outcomes of `execute.ts`.
 */
export const MCP_LOG_MESSAGE_RULES: Record<McpLogMessageOutcome, readonly (readonly string[])[]> = {
  blocked: [['Blocked by guardrail'], ['Response blocked by guardrail']],
  rate_limited: [['Rate limit reached']],
  auth_required: [['OAuth sign-in required']],
  not_allowed: [
    ['Tool "', '" is disabled on MCP server '],
    ['Tool "', '" is awaiting review on MCP server '],
    ['Unknown tool'],
  ],
};

const MESSAGE_OUTCOME_ORDER: readonly McpLogMessageOutcome[] = ['blocked', 'rate_limited', 'auth_required', 'not_allowed'];

export function isMcpLogOutcome(value: unknown): value is McpLogOutcome {
  return typeof value === 'string' && (MCP_LOG_OUTCOMES as readonly string[]).includes(value);
}

function matchesRule(message: string, rule: readonly string[]): boolean {
  if (!message.startsWith(rule[0])) return false;
  let at = rule[0].length;
  for (const segment of rule.slice(1)) {
    const found = message.indexOf(segment, at);
    if (found < 0) return false;
    at = found + segment.length;
  }
  return true;
}

/** The message outcome an error message belongs to, if any. */
export function mcpMessageOutcomeOf(message: string | undefined | null): McpLogMessageOutcome | undefined {
  if (!message) return undefined;
  return MESSAGE_OUTCOME_ORDER.find((outcome) => MCP_LOG_MESSAGE_RULES[outcome].some((rule) => matchesRule(message, rule)));
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `LIKE` patterns (to be used with `ESCAPE '\'`), one for each rule of the outcome. */
export function mcpOutcomeLikePatterns(outcome: McpLogMessageOutcome): string[] {
  return MCP_LOG_MESSAGE_RULES[outcome].map((rule) => `${rule.map(escapeLike).join('%')}%`);
}

/**
 * SQL condition for an outcome over the `status` and `errorMessage` columns. Binds its patterns into `params`
 * under names that carry the outcome (`${key}_${outcome}_<n>`, named `@` parameters as the providers write them),
 * so several conditions of different outcomes can share one `params` without overwriting each other.
 */
export function mcpOutcomeSqlCondition(
  outcome: McpLogOutcome,
  params: Record<string, unknown>,
  key = 'outcome',
): string {
  if (outcome === 'success') return `status = 'success'`;
  const messageMatch = (messageOutcome: McpLogMessageOutcome, prefix: string): string => {
    const ors = mcpOutcomeLikePatterns(messageOutcome).map((pattern, index) => {
      const name = `${prefix}_${messageOutcome}_${index}`;
      params[name] = pattern;
      return `errorMessage LIKE @${name} ESCAPE '\\'`;
    });
    return `(${ors.join(' OR ')})`;
  };
  if (outcome === 'error') {
    const others = MESSAGE_OUTCOME_ORDER.map((other) => messageMatch(other, `${key}_error`));
    return `(status = 'error' AND (errorMessage IS NULL OR NOT (${others.join(' OR ')})))`;
  }
  return `(status = 'error' AND ${messageMatch(outcome, key)})`;
}

/**
 * The SQL clauses of the log filters beyond status / dates / keyword (tool, outcome, caller), binding into `params`.
 * Shared by the SQLite and PostgreSQL providers.
 */
export function mcpLogExtraSqlClauses(
  options: {
    toolName?: string;
    outcome?: McpLogOutcome;
    callerType?: string;
    callerUserId?: string;
    callerTokenId?: string;
  } | undefined,
  params: Record<string, unknown>,
): string[] {
  const clauses: string[] = [];
  if (options?.toolName) { clauses.push('toolName = @toolName'); params.toolName = options.toolName; }
  if (options?.outcome) clauses.push(mcpOutcomeSqlCondition(options.outcome, params));
  if (options?.callerType) { clauses.push('callerType = @callerType'); params.callerType = options.callerType; }
  if (options?.callerUserId) { clauses.push('callerUserId = @callerUserId'); params.callerUserId = options.callerUserId; }
  if (options?.callerTokenId) { clauses.push('callerTokenId = @callerTokenId'); params.callerTokenId = options.callerTokenId; }
  return clauses;
}

function ruleRegexSource(rule: readonly string[]): string {
  return `^${rule.map(escapeRegex).join('[\\s\\S]*')}`;
}

/** Mongo aggregation expression: true when the error message belongs to one of these outcomes. */
export function mcpOutcomeMongoExpr(outcomes: readonly McpLogMessageOutcome[]): Record<string, unknown> {
  return {
    $or: outcomes.flatMap((outcome) => MCP_LOG_MESSAGE_RULES[outcome]).map((rule) => ({
      $regexMatch: { input: { $ifNull: ['$errorMessage', ''] }, regex: ruleRegexSource(rule) },
    })),
  };
}

/** Mongo condition for an outcome (anchored regexes, input escaped). */
export function mcpOutcomeMongoCondition(outcome: McpLogOutcome): Record<string, unknown> {
  if (outcome === 'success') return { status: 'success' };
  const regexes = (messageOutcome: McpLogMessageOutcome): RegExp[] => MCP_LOG_MESSAGE_RULES[messageOutcome]
    .map((rule) => new RegExp(ruleRegexSource(rule)));
  if (outcome === 'error') {
    return {
      status: 'error',
      $nor: MESSAGE_OUTCOME_ORDER.flatMap(regexes).map((regex) => ({ errorMessage: regex })),
    };
  }
  return { status: 'error', $or: regexes(outcome).map((regex) => ({ errorMessage: regex })) };
}
