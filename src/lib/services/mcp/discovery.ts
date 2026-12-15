/**
 * What discovery reads from an upstream MCP server — shared by the remote
 * (HTTP) client and the stdio runner so both read `initialize` and
 * `tools/list` the same way.
 *
 * A tool list comes from a third party, so what it may bring in is bounded
 * here: a description and a title are cut at the window the definition scan
 * reads, an input schema above `MCP_MAX_TOOL_SCHEMA_BYTES` is replaced by a
 * marked stand-in (the scan rates that high, so the tool waits for review),
 * and a list keeps at most `MCP_MAX_TOOLS_PER_SERVER` tools and
 * `MCP_MAX_DISCOVERY_BYTES` bytes.
 */

import { getConfig } from '@/lib/core/config';
import type { IMcpTool, IMcpToolAnnotations } from '@/lib/database';
import { DEFINITION_SCAN_WINDOW_CHARS, SCHEMA_OMITTED_KEY } from './definitionScan';

/** Server instructions longer than this are cut — they ride in every client's system prompt. */
export const MCP_INSTRUCTIONS_MAX_CHARS = 8_000;

/**
 * How many `tools/list` pages discovery follows. A server that keeps handing
 * out new cursors past this is cut off rather than followed forever.
 */
export const MAX_TOOL_LIST_PAGES = 50;

/** Why a tool list was cut short (see `capDiscoveredTools`). */
export interface McpDiscoveryTruncation {
  /** `tools`: the server lists more tools than `MCP_MAX_TOOLS_PER_SERVER`; `bytes`: the list is larger than `MCP_MAX_DISCOVERY_BYTES`. */
  reason: 'tools' | 'bytes';
  /** The limit that was reached (a number of tools, or of bytes). */
  limit: number;
  /** How many tools were kept. */
  kept: number;
}

export interface McpDiscovery {
  tools: IMcpTool[];
  /**
   * The server's `instructions`: a string when it sent some, `null` when it
   * answered `initialize` without any, `undefined` when that is not known
   * (the handshake failed or the source cannot report it).
   */
  instructions?: string | null;
  /** Set when the server's tool list was cut short: the tools kept are the first ones it listed. */
  discoveryTruncated?: McpDiscoveryTruncation;
}

/** Trimmed and bounded instructions text, or `undefined` when there is none. */
export function normalizeMcpInstructions(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  return text.length > MCP_INSTRUCTIONS_MAX_CHARS ? text.slice(0, MCP_INSTRUCTIONS_MAX_CHARS) : text;
}

/** Why an API body's `instructions` is unacceptable, or null when it is fine (a string, or null to clear). */
export function mcpInstructionsInputError(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return 'instructions must be a string or null';
  if (value.trim().length > MCP_INSTRUCTIONS_MAX_CHARS) {
    return `instructions must be at most ${MCP_INSTRUCTIONS_MAX_CHARS} characters`;
  }
  return null;
}

/** The `instructions` of an `initialize` result: `null` when the server sent none. */
export function readInitializeInstructions(result: unknown): string | null {
  if (!result || typeof result !== 'object') return null;
  return normalizeMcpInstructions((result as { instructions?: unknown }).instructions) ?? null;
}

interface RawTool {
  name?: unknown;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: unknown;
}

/** `text` cut at `max` characters, never between the two halves of a surrogate pair. */
function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/**
 * How deeply an input schema or an annotations object may nest and still be stored. Far beyond any real schema, and
 * far below what the code that hashes and walks a definition recurses through.
 */
export const MAX_DEFINITION_NESTING = 64;

/** Whether `value` nests objects or arrays more than `max` levels deep (walked without recursion; stops at the limit). */
function nestsDeeperThan(value: unknown, max: number): boolean {
  if (value === null || typeof value !== 'object') return false;
  const pending: Array<{ node: object; depth: number }> = [{ node: value, depth: 1 }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    if (next.depth > max) return true;
    for (const child of Object.values(next.node)) {
      if (child !== null && typeof child === 'object') pending.push({ node: child, depth: next.depth + 1 });
    }
  }
  return false;
}

/** The size of `value` as JSON, in bytes; `null` when it cannot be written out (nested too deeply to serialize). */
function jsonBytes(value: unknown): number | null {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json);
  } catch {
    return null;
  }
}

/** The stand-in stored for an input schema above the limit: the tool stays, without parameters, and the scan rates it high. */
function omittedSchema(bytes: number | null): Record<string, unknown> {
  return { type: 'object', properties: {}, [SCHEMA_OMITTED_KEY]: bytes === null ? {} : { bytes } };
}

/**
 * One discovered tool held to the limits: its title and description cut at the window the scan reads, an input
 * schema above `maxSchemaBytes` (or nested beyond `MAX_DEFINITION_NESTING`) replaced by a marked stand-in, and
 * annotations nested beyond that dropped. Idempotent, and the very tool when nothing needed cutting.
 */
export function limitDiscoveredTool(tool: IMcpTool, maxSchemaBytes: number): IMcpTool {
  const title = typeof tool.title === 'string' ? cutText(tool.title, DEFINITION_SCAN_WINDOW_CHARS) : tool.title;
  const description = typeof tool.description === 'string'
    ? cutText(tool.description, DEFINITION_SCAN_WINDOW_CHARS)
    : tool.description;
  const bytes = nestsDeeperThan(tool.inputSchema, MAX_DEFINITION_NESTING) ? null : jsonBytes(tool.inputSchema);
  const oversize = bytes === null || bytes > maxSchemaBytes;
  const dropAnnotations = tool.annotations !== undefined && nestsDeeperThan(tool.annotations, MAX_DEFINITION_NESTING);
  if (title === tool.title && description === tool.description && !oversize && !dropAnnotations) return tool;
  const { annotations, ...rest } = tool;
  return {
    ...rest,
    ...(title !== undefined ? { title } : {}),
    description,
    inputSchema: oversize ? omittedSchema(bytes) : tool.inputSchema,
    ...(annotations !== undefined && !dropAnnotations ? { annotations } : {}),
  };
}

/** One `tools/list` result: its tools in stored form, and the cursor of the next page if there is one. */
export function readToolListPage(result: unknown): { tools: IMcpTool[]; nextCursor?: string } {
  if (!result || typeof result !== 'object') return { tools: [] };
  const page = result as { tools?: unknown; nextCursor?: unknown };
  const { maxSchemaBytes } = getConfig().mcp.discovery;
  const tools = (Array.isArray(page.tools) ? page.tools as RawTool[] : [])
    .filter((t): t is RawTool & { name: string } => typeof t?.name === 'string' && t.name !== '')
    .map((t) => {
      const title = typeof t.title === 'string' ? t.title.trim() : '';
      return limitDiscoveredTool({
        name: t.name,
        ...(title ? { title } : {}),
        description: typeof t.description === 'string' && t.description ? t.description : t.name,
        inputSchema: t.inputSchema && typeof t.inputSchema === 'object'
          ? t.inputSchema as Record<string, unknown>
          : { type: 'object', properties: {} },
        ...(t.annotations && typeof t.annotations === 'object'
          ? { annotations: t.annotations as IMcpToolAnnotations }
          : {}),
      }, maxSchemaBytes);
    });
  return {
    tools,
    ...(typeof page.nextCursor === 'string' ? { nextCursor: page.nextCursor } : {}),
  };
}

export type McpDiscoveryLimits = ReturnType<typeof getConfig>['mcp']['discovery'];

/**
 * Collects the tools of a list page by page and stops at the first limit it reaches. Each tool is held to the
 * per-tool limits first (`limitDiscoveredTool`), so a list read page by page and one read at once end up the same.
 * The tools kept are the first ones the server listed; once a limit is reached, later tools are not kept and the
 * caller should stop asking for more pages (`truncation` is set).
 */
export interface DiscoveryBudget {
  add(tools: readonly IMcpTool[]): void;
  readonly tools: IMcpTool[];
  readonly truncation: McpDiscoveryTruncation | undefined;
}

export function createDiscoveryBudget(limits: McpDiscoveryLimits = getConfig().mcp.discovery): DiscoveryBudget {
  const kept: IMcpTool[] = [];
  let bytes = 0;
  let truncation: McpDiscoveryTruncation | undefined;
  return {
    get tools() { return kept; },
    get truncation() { return truncation; },
    add(tools) {
      for (const candidate of tools) {
        if (truncation) return;
        if (kept.length >= limits.maxTools) {
          truncation = { reason: 'tools', limit: limits.maxTools, kept: kept.length };
          return;
        }
        const tool = limitDiscoveredTool(candidate, limits.maxSchemaBytes);
        const size = jsonBytes(tool);
        if (size === null || bytes + size > limits.maxBytes) {
          truncation = { reason: 'bytes', limit: limits.maxBytes, kept: kept.length };
          return;
        }
        bytes += size;
        kept.push(tool);
      }
    },
  };
}

/**
 * A whole tool list held to `MCP_MAX_TOOLS_PER_SERVER` tools and `MCP_MAX_DISCOVERY_BYTES` bytes, each tool to the
 * per-tool limits. `truncation` is set when the list was cut short.
 */
export function capDiscoveredTools(
  tools: readonly IMcpTool[],
  limits?: McpDiscoveryLimits,
): { tools: IMcpTool[]; truncation?: McpDiscoveryTruncation } {
  const budget = createDiscoveryBudget(limits);
  budget.add(tools);
  return { tools: budget.tools, ...(budget.truncation ? { truncation: budget.truncation } : {}) };
}
