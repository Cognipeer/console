/**
 * The names an agent run exposes for its MCP tools.
 *
 * An MCP tool keeps its own name unless that name is already used in the run
 * (by another server's tool, or by any other bound tool) or is not a valid
 * provider tool name. Then it becomes `<serverKey>__<name>`, fitted to 64
 * characters, so two servers' tools can never shadow each other — or a
 * Console tool — under one name. Only the model-facing name changes: the call
 * still goes to the server and tool it was built for.
 *
 * An action of a Tools-service tool is named the same way, with `tool:<toolKey>` as its source key
 * (`tool_<toolKey>__<name>`), so the two kinds of source never shadow each other either.
 */
import { createHash } from 'crypto';
import { ALL_SOURCE_TOOLS } from '@/lib/shared/agentToolBindings';

/**
 * The tool name that, in an MCP binding's `toolNames`, binds every tool the server has when a run starts (instead of
 * the ones named). A person's own agent in a portal binds whole servers this way; so does "All tools" in the agent
 * editor (`@/lib/shared/agentToolBindings`, which also covers the `tool` source).
 */
export const ALL_MCP_SERVER_TOOLS = ALL_SOURCE_TOOLS;

/**
 * The names of the tools Console builds for an agent run besides the ones that are bound (`agentChatRun.ts`), apart
 * from the system tools that are bound (web search, web fetch, browser, channels: a bound tool of that name is found
 * among the built ones). A bound tool that carries one of these names is told apart by its source's key, so it can
 * neither shadow the platform's tool nor be taken for it.
 *
 * Names a third-party server may well use for its own tools (`generate_image`, `describe_image`) are not here: a
 * server that has one keeps it, and the approval settings still tell the two apart (`agentHumanInTheLoop.ts`).
 */
export const PLATFORM_TOOL_NAMES: readonly string[] = [
  'memory_search',
  'memory_write',
  'memory_forget',
  'conversation_search',
  'knowledge_search',
  'knowledge_read_document',
  'knowledge_read_document_lines',
  'sandbox_exec',
  'sandbox_run_code',
  'sandbox_write_file',
  'sandbox_read_file',
  'sandbox_list_files',
  'sandbox_preview_link',
  'read',
  'session_files_list',
  'session_files_read',
  'session_files_view_image',
  'session_files_create',
  'session_files_append',
  'reminder_set',
  'reminder_list',
  'reminder_cancel',
  'check_background_tasks',
  'ask_user_question',
];

const MAX_NAME_CHARS = 64;
const VALID_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function sanitize(part: string): string {
  const cleaned = part.replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || 'tool';
}

function fit(name: string, seed: string): string {
  if (name.length <= MAX_NAME_CHARS) return name;
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 8);
  return `${name.slice(0, MAX_NAME_CHARS - 9)}_${hash}`;
}

/**
 * One exposed name per entry, in order. `reserved`: names the run already uses
 * for tools that are not MCP tools; those keep their names.
 */
export function exposedMcpToolNames(
  entries: ReadonlyArray<{ serverKey: string; name: string }>,
  reserved: Iterable<string>,
): string[] {
  const taken = new Set(reserved);
  const counts = new Map<string, number>();
  for (const { name } of entries) counts.set(name, (counts.get(name) ?? 0) + 1);

  const keeps = entries.map(({ name }) => counts.get(name) === 1 && !taken.has(name) && VALID_NAME_RE.test(name));
  entries.forEach(({ name }, index) => {
    if (keeps[index]) taken.add(name);
  });

  return entries.map(({ serverKey, name }, index) => {
    if (keeps[index]) return name;
    const seed = `${serverKey}\u0000${name}`;
    const base = fit(`${sanitize(serverKey)}__${sanitize(name)}`, seed);
    let candidate = base;
    for (let suffix = 2; taken.has(candidate); suffix += 1) {
      candidate = fit(`${base}_${suffix}`, `${seed}\u0000${suffix}`);
    }
    taken.add(candidate);
    return candidate;
  });
}
