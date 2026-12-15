/**
 * The shape of operator-set rate limits on an MCP server, and the pure functions
 * around it (validation, the stored form, which rules apply to a call, wording).
 * No server imports: the dashboard imports this file too. The counting is in
 * `rateLimits.ts`.
 *
 * Stored in `server.metadata.rateLimits`, keyed by the REAL tool name like the
 * other per-tool operator settings (no schema change):
 *
 *   { server?: Rule[], tools?: { [realToolName]: Rule[] } }
 *   Rule = { max, window: 'minute' | 'hour' | 'day', per: 'all' | 'caller' }
 *
 * `per: 'all'` counts every call of the target together; `per: 'caller'` counts
 * each caller on its own.
 */

export type McpRateLimitWindow = 'minute' | 'hour' | 'day';
export type McpRateLimitPer = 'all' | 'caller';

export interface McpRateLimitRule {
  /** Calls allowed in one window: an integer, 1 to 1 000 000. */
  max: number;
  window: McpRateLimitWindow;
  per: McpRateLimitPer;
}

export interface McpRateLimits {
  /** Every call to the server, whatever the tool. */
  server?: McpRateLimitRule[];
  /** Rules of one tool, keyed by its real name. */
  tools?: Record<string, McpRateLimitRule[]>;
}

export const MCP_RATE_LIMIT_WINDOW_SECONDS: Record<McpRateLimitWindow, number> = {
  minute: 60,
  hour: 3600,
  day: 86_400,
};

export const MCP_RATE_LIMIT_MAX = 1_000_000;
export const MCP_RATE_LIMIT_MAX_RULES = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isWindow(value: unknown): value is McpRateLimitWindow {
  return value === 'minute' || value === 'hour' || value === 'day';
}

function isPer(value: unknown): value is McpRateLimitPer {
  return value === 'all' || value === 'caller';
}

// ── Validation ────────────────────────────────────────────────────────────

/** The rules of one target, checked; `label` names the target in the message. */
function parseRules(raw: unknown, label: string): { error: string } | { rules: McpRateLimitRule[] } {
  if (!Array.isArray(raw)) return { error: `rateLimits ${label} must be an array of rules` };
  if (raw.length > MCP_RATE_LIMIT_MAX_RULES) {
    return { error: `rateLimits ${label} may have at most ${MCP_RATE_LIMIT_MAX_RULES} rules` };
  }
  const rules: McpRateLimitRule[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isRecord(item)) return { error: `Each rule of rateLimits ${label} must be { "max", "window", "per" }` };
    const { max, window, per } = item;
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1 || max > MCP_RATE_LIMIT_MAX) {
      return { error: `rateLimits ${label}: "max" must be an integer from 1 to ${MCP_RATE_LIMIT_MAX}` };
    }
    if (!isWindow(window)) return { error: `rateLimits ${label}: "window" must be "minute", "hour" or "day"` };
    if (!isPer(per)) return { error: `rateLimits ${label}: "per" must be "all" or "caller"` };
    const id = `${window}:${per}`;
    if (seen.has(id)) {
      return { error: `rateLimits ${label} has two rules for the same window and "per" (${window}, ${per})` };
    }
    seen.add(id);
    rules.push({ max, window, per });
  }
  return { rules };
}

/**
 * The `rateLimits` of an update body, checked for shape. `null` (or nothing left
 * after dropping empty lists) removes the limits: `{ value: null }`. Whether the
 * named tools exist is checked where the tool list is known (`unknownRateLimitTools`).
 */
export function parseRateLimitsInput(raw: unknown): { error: string } | { value: McpRateLimits | null } {
  if (raw === null) return { value: null };
  if (!isRecord(raw)) return { error: 'rateLimits must be { "server"?: [...], "tools"?: { ... } }, or null to remove them' };
  const extra = Object.keys(raw).filter((key) => key !== 'server' && key !== 'tools');
  if (extra.length) return { error: `rateLimits has an unknown field "${extra[0].slice(0, 40)}"` };

  const out: McpRateLimits = {};
  if (raw.server !== undefined) {
    const parsed = parseRules(raw.server, 'server');
    if ('error' in parsed) return parsed;
    if (parsed.rules.length) out.server = parsed.rules;
  }
  if (raw.tools !== undefined) {
    if (!isRecord(raw.tools)) return { error: 'rateLimits tools must be an object keyed by tool name' };
    // Tool names are the caller's text: a map without a prototype keeps `__proto__` an ordinary key.
    const tools = Object.create(null) as Record<string, McpRateLimitRule[]>;
    for (const [name, rules] of Object.entries(raw.tools)) {
      const parsed = parseRules(rules, `tool "${name.slice(0, 80)}"`);
      if ('error' in parsed) return parsed;
      if (parsed.rules.length) tools[name] = parsed.rules;
    }
    if (Object.keys(tools).length) out.tools = tools;
  }
  return { value: out.server || out.tools ? out : null };
}

/** A message for rules that cannot be saved, or null (the dashboard's form checks with this before sending). */
export function rateLimitRulesError(rules: McpRateLimitRule[]): string | null {
  const parsed = parseRules(rules, 'rules');
  return 'error' in parsed ? parsed.error : null;
}

/** Tool names in `limits` that the server does not have. */
export function unknownRateLimitTools(limits: McpRateLimits, knownToolNames: Iterable<string>): string[] {
  const known = new Set(knownToolNames);
  return Object.keys(limits.tools ?? {}).filter((name) => !known.has(name));
}

// ── Stored form ───────────────────────────────────────────────────────────

function cleanRules(raw: unknown): McpRateLimitRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: McpRateLimitRule[] = [];
  for (const item of raw) {
    if (isRecord(item) && typeof item.max === 'number' && item.max >= 1 && isWindow(item.window) && isPer(item.per)) {
      rules.push({ max: item.max, window: item.window, per: item.per });
    }
  }
  return rules;
}

/**
 * The limits stored on a server (nothing when it has none). The tools map has no
 * prototype: tool names come from the upstream, so `__proto__` is an ordinary key.
 */
export function getMcpRateLimits(server: { metadata?: unknown }): McpRateLimits | undefined {
  const raw = (server.metadata as Record<string, unknown> | undefined)?.rateLimits;
  if (!isRecord(raw)) return undefined;
  const out: McpRateLimits = {};
  const serverRules = cleanRules(raw.server);
  if (serverRules.length) out.server = serverRules;
  if (isRecord(raw.tools)) {
    const tools = Object.create(null) as Record<string, McpRateLimitRule[]>;
    for (const [name, rules] of Object.entries(raw.tools)) {
      const cleaned = cleanRules(rules);
      if (cleaned.length) tools[name] = cleaned;
    }
    if (Object.keys(tools).length) out.tools = tools;
  }
  return out.server || out.tools ? out : undefined;
}

const plainRule = (rule: McpRateLimitRule): McpRateLimitRule => ({ max: rule.max, window: rule.window, per: rule.per });

/** The metadata with `limits` stored in it; none (or empty) removes the key. Never stores `undefined`. */
export function metadataWithRateLimits(
  metadata: Record<string, unknown> | undefined,
  limits: McpRateLimits | null | undefined,
): Record<string, unknown> {
  const next = { ...(metadata ?? {}) };
  const toolEntries = Object.entries(limits?.tools ?? {}).filter(([, rules]) => rules.length);
  if (limits?.server?.length || toolEntries.length) {
    const stored: Record<string, unknown> = {};
    if (limits?.server?.length) stored.server = limits.server.map(plainRule);
    if (toolEntries.length) {
      stored.tools = Object.fromEntries(toolEntries.map(([name, rules]) => [name, rules.map(plainRule)]));
    }
    next.rateLimits = stored;
  } else {
    delete next.rateLimits;
  }
  return next;
}

// ── Which rules apply ─────────────────────────────────────────────────────

export interface ApplicableRateLimit {
  target: 'server' | 'tool';
  rule: McpRateLimitRule;
}

/** The rules a call to `realToolName` is held to: the server's, then the tool's. */
export function applicableRateLimits(limits: McpRateLimits | undefined, realToolName: string): ApplicableRateLimit[] {
  if (!limits) return [];
  const out: ApplicableRateLimit[] = (limits.server ?? []).map((rule) => ({ target: 'server' as const, rule }));
  const tools = limits.tools;
  if (tools && Object.prototype.hasOwnProperty.call(tools, realToolName)) {
    for (const rule of tools[realToolName]) out.push({ target: 'tool', rule });
  }
  return out;
}

// ── Wording ───────────────────────────────────────────────────────────────

/** `60 calls per minute`, `1 call per hour per caller`. */
export function describeRateLimitRule(rule: McpRateLimitRule): string {
  return `${rule.max} ${rule.max === 1 ? 'call' : 'calls'} per ${rule.window}${rule.per === 'caller' ? ' per caller' : ''}`;
}

/** `60/min`, `5/hour`, `100/day`, with ` · per caller` for a per-caller rule (a badge on a tool). */
export function shortRateLimitRule(rule: McpRateLimitRule): string {
  const unit = rule.window === 'minute' ? 'min' : rule.window;
  return `${rule.max}/${unit}${rule.per === 'caller' ? ' · per caller' : ''}`;
}
