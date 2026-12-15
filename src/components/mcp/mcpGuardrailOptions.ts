/**
 * The workspace's guardrails as the MCP guardrail pickers list them: the
 * guardrail on a server's tool calls and the one that checks its tool
 * definitions. A server selects a guardrail; the guardrail's own mode applies.
 */

export type McpGuardrailOptionMode = 'enforce' | 'monitor' | 'disabled';

export interface McpGuardrailOption {
  key: string;
  name: string;
  mode: McpGuardrailOptionMode;
  /** A tool hook (`tool.pre` / `tool.post`) is on: the guardrail checks tool calls. */
  toolBound: boolean;
  /** `input.pre` or `tool.post` is on: the guardrail can check tool definitions. */
  definitionBound: boolean;
}

const MODE_LABELS: Record<McpGuardrailOptionMode, string> = {
  enforce: 'enforce',
  monitor: 'monitor',
  disabled: 'disabled',
};

/** What each mode does to an MCP tool call, for the picker's hint. */
export const MCP_GUARDRAIL_MODE_HINTS: Record<McpGuardrailOptionMode, string> = {
  enforce: 'Enforce: a blocking finding stops the call.',
  monitor: 'Monitor: findings are recorded and the call still runs.',
  disabled: 'Disabled: the guardrail checks nothing until it is turned on.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function modeOf(raw: Record<string, unknown>): McpGuardrailOptionMode {
  if (raw.enabled === false || raw.mode === 'disabled') return 'disabled';
  return raw.mode === 'monitor' ? 'monitor' : 'enforce';
}

/** The `guardrails` of a `/api/guardrails` response, as picker options. */
export function readMcpGuardrailOptions(data: unknown): McpGuardrailOption[] {
  const list = isRecord(data) && Array.isArray(data.guardrails) ? data.guardrails : [];
  const options: McpGuardrailOption[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.key !== 'string' || !item.key) continue;
    const authored = isRecord(item.hooks) && isRecord(item.hooks.bindings);
    const bindings = authored ? (item.hooks as { bindings: Record<string, unknown> }).bindings : {};
    const on = (hook: string) => isRecord(bindings[hook]) && (bindings[hook] as { enabled?: unknown }).enabled === true;
    options.push({
      key: item.key,
      name: typeof item.name === 'string' && item.name ? item.name : item.key,
      mode: modeOf(item),
      toolBound: on('tool.pre') || on('tool.post'),
      // A guardrail saved before hooks existed runs its checks on input (and/or output) only.
      definitionBound: authored ? on('input.pre') || on('tool.post') : item.target !== 'output',
    });
  }
  return options;
}

/**
 * The tenant's default tool guardrail (`DEFAULT_TOOL_GUARDRAIL_KEY` in
 * guardrail/hooks/engine.ts). A server binding saved without a key runs it; it
 * is created on first use, so it may not be listed yet.
 */
export const DEFAULT_TOOL_GUARDRAIL_KEY = 'tool-safety-default';

/**
 * The tenant-wide guardrail a NEW server from outside Console starts with when it is created with no guardrail of its
 * own (`DEFAULT_MCP_RESULT_CHECK_KEY` in `lib/services/mcp/defaultResultCheck.ts`; a test keeps the two equal). It
 * checks results for hidden instructions and credentials and only records what it finds. The server's binding says
 * `monitor` too, so the check never blocks whatever the guardrail's own mode becomes.
 */
export const DEFAULT_RESULT_CHECK_GUARDRAIL_KEY = 'mcp-result-check-default';

/**
 * The source types a new server starts with the default result check for: the ones whose tool definitions and results
 * come from outside Console (`startsWithDefaultResultCheck` in `defaultResultCheck.ts`, which a test compares this list
 * with). An internal-service server and a composite one are not among them.
 */
export const DEFAULT_RESULT_CHECK_SOURCES: readonly string[] = ['remote', 'stdio', 'openapi'];

/** Is this the binding a new server starts with: the default result check, in monitor mode? */
export function isDefaultResultCheckBinding(
  binding: { mode?: string; guardrailKey?: string } | null | undefined,
): boolean {
  return binding?.mode === 'monitor' && binding.guardrailKey === DEFAULT_RESULT_CHECK_GUARDRAIL_KEY;
}

/** A guardrail template meant for MCP servers, from the guardrail module's catalog. */
export interface McpGuardrailTemplate {
  key: string;
  name: string;
  description: string;
  recommended: boolean;
}

/** The templates of a `/api/guardrails/templates` response meant for MCP servers, recommended first. */
export function readMcpGuardrailTemplates(data: unknown): McpGuardrailTemplate[] {
  const list = isRecord(data) && Array.isArray(data.templates) ? data.templates : [];
  const templates: McpGuardrailTemplate[] = [];
  for (const item of list) {
    if (!isRecord(item) || typeof item.key !== 'string' || !item.key) continue;
    if (!Array.isArray(item.attachTo) || !item.attachTo.includes('mcp')) continue;
    templates.push({
      key: item.key,
      name: typeof item.name === 'string' && item.name ? item.name : item.key,
      description: typeof item.description === 'string' ? item.description : '',
      recommended: item.recommended === true,
    });
  }
  return templates.sort((a, b) => Number(b.recommended) - Number(a.recommended));
}

/** The guardrail a template apply (`POST /api/guardrails/templates/:key/apply`) created, as a picker option. */
export function readAppliedMcpGuardrail(data: unknown): McpGuardrailOption | undefined {
  return isRecord(data) ? readMcpGuardrailOptions({ guardrails: [data.guardrail] })[0] : undefined;
}

/**
 * The plain label of a bound guardrail that the picker's list does not hold. The list is the project's own guardrails; a
 * tenant-wide one (the two defaults) is not in it, whether or not it exists. `resolved` is what the server answered
 * (`GET /api/mcp/:id` looks the key up project first, then tenant-wide): true = it exists, false = it is gone, absent =
 * not known, which never calls a default "not found".
 */
export function unlistedGuardrailLabel(key: string, resolved?: boolean | null): string {
  if (key === DEFAULT_TOOL_GUARDRAIL_KEY) return 'Default tool guardrail';
  if (key === DEFAULT_RESULT_CHECK_GUARDRAIL_KEY && resolved !== false) return 'Default result check';
  if (resolved === true) return `${key} · workspace-wide`;
  return `${key} · not found`;
}

/** Picker entries; a selected key that is not listed (a tenant-wide default, deleted, or another project's) stays visible. */
export function mcpGuardrailSelectData(
  options: McpGuardrailOption[],
  selectedKey?: string | null,
  resolved?: boolean | null,
): Array<{ value: string; label: string }> {
  const data = options.map((option) => ({ value: option.key, label: `${option.name} · ${MODE_LABELS[option.mode]}` }));
  if (selectedKey && !options.some((option) => option.key === selectedKey)) {
    data.unshift({ value: selectedKey, label: unlistedGuardrailLabel(selectedKey, resolved) });
  }
  return data;
}
