/**
 * The pure half of the agent's Tools: what a binding takes from its source, how a choice in the source catalog or the
 * source's tool drawer becomes a binding, and the "All tools" (`*`) bindings read against the sources' current tools.
 *
 * A source is bound in one of two ways:
 *  - all its tools (`toolNames: ['*']`, `@/lib/shared/agentToolBindings`): the source decides, so a tool it gains later
 *    is bound too. MCP servers and tools (connector, OpenAPI) only: a flow or the channel tools name theirs, so "all"
 *    there is every tool the source has now, by name;
 *  - the tools picked, by name.
 * "Read-only" in the catalog is a pick: the source's tools that only read when they are added.
 */

import { ALL_SOURCE_TOOLS, bindsAllTools } from '@/lib/shared/agentToolBindings';
import type { ToolKind } from '@/lib/services/tools/actionAnnotations';
import type { ToolBinding, ToolSourceGroup } from './toolSources';

export { ALL_SOURCE_TOOLS, bindsAllTools };

type SourceRef = { source: ToolBinding['source']; sourceKey: string };
type GroupLike = Pick<ToolSourceGroup, 'source' | 'sourceKey' | 'tools'>;

/** How a source is (or will be) bound. */
export type SourceSelection = { mode: 'all' } | { mode: 'pick'; names: string[] };

/** The choice the catalog offers for each source it adds. */
export type AddMode = 'all' | 'reads' | 'pick';

/** The source can be bound with `*` (it follows the source); the others are bound by name. */
export function followsSource(ref: Pick<SourceRef, 'source'>): boolean {
  return ref.source === 'mcp' || ref.source === 'tool';
}

export const sameSource = (a: SourceRef, b: SourceRef) => a.source === b.source && a.sourceKey === b.sourceKey;

/** The source's tools the binding takes, in the source's order. Without the source, the names the binding lists. */
export function usedToolNames(binding: Pick<ToolBinding, 'toolNames'> | undefined, group: GroupLike | undefined): string[] {
  if (!binding) return [];
  if (!group) return bindsAllTools(binding) ? [] : [...binding.toolNames];
  if (bindsAllTools(binding)) return group.tools.map((tool) => tool.name);
  const names = new Set(binding.toolNames);
  return group.tools.filter((tool) => names.has(tool.name)).map((tool) => tool.name);
}

/** What the drawer shows for a bound source. */
export function selectionOf(binding: Pick<ToolBinding, 'toolNames'> | undefined, group: GroupLike | undefined): SourceSelection {
  if (bindsAllTools(binding)) return { mode: 'all' };
  return { mode: 'pick', names: usedToolNames(binding, group) };
}

/** The source's tools that only read. */
export function readToolNames(group: GroupLike): string[] {
  return group.tools.filter((tool) => tool.kind === 'reads').map((tool) => tool.name);
}

/** How many of the given tools are of each kind (a tool whose source says nothing counts as `nohints`). */
export function kindCounts(tools: ReadonlyArray<{ kind?: ToolKind }>): Record<ToolKind, number> {
  const counts: Record<ToolKind, number> = { reads: 0, writes: 0, destructive: 0, nohints: 0 };
  for (const tool of tools) counts[tool.kind ?? 'nohints'] += 1;
  return counts;
}

/** The catalog's choice for a source as a selection: "Read-only" is the source's reading tools now. */
export function selectionForAddMode(group: GroupLike, mode: AddMode, picked: readonly string[]): SourceSelection {
  if (mode === 'all') return { mode: 'all' };
  if (mode === 'reads') return { mode: 'pick', names: readToolNames(group) };
  return { mode: 'pick', names: [...picked] };
}

/** The tool names a selection binds now (what the agent gets today). */
export function selectedToolNames(group: GroupLike, selection: SourceSelection): string[] {
  if (selection.mode === 'all') return group.tools.map((tool) => tool.name);
  const names = new Set(selection.names);
  return group.tools.filter((tool) => names.has(tool.name)).map((tool) => tool.name);
}

/**
 * The binding for a selection. "All tools" of a source that follows its tools is `*`; of another source, every name
 * it has now. `previous`: the source's binding as it is, whose config (a flow's options, the channel tools' settings)
 * is kept. A selection that names no tool binds nothing (null).
 */
export function bindingFor(group: GroupLike, selection: SourceSelection, previous?: ToolBinding): ToolBinding | null {
  const toolNames = selection.mode === 'all' && followsSource(group)
    ? [ALL_SOURCE_TOOLS]
    : selection.mode === 'all'
      ? group.tools.map((tool) => tool.name)
      : selectedToolNames(group, selection);
  if (toolNames.length === 0) return null;
  return {
    source: group.source,
    sourceKey: group.sourceKey,
    toolNames,
    ...(previous?.config ? { config: previous.config } : {}),
  };
}

/** The bindings with `next` in place of its source's binding (where it was), or added at the end. */
export function withBinding(bindings: ToolBinding[], next: ToolBinding): ToolBinding[] {
  const index = bindings.findIndex((binding) => sameSource(binding, next));
  if (index === -1) return [...bindings, next];
  return bindings.map((binding, i) => (i === index ? next : binding));
}

/** The bindings without the source's. */
export function withoutSource(bindings: ToolBinding[], ref: SourceRef): ToolBinding[] {
  return bindings.filter((binding) => !sameSource(binding, ref));
}

// ── "All tools" read against the records ──────────────────────────────────

/** The part of a tool record (`/api/tools`) an "All tools" binding is read against. */
export interface AllToolsToolRecord {
  key: string;
  actions?: ReadonlyArray<{ key: string }>;
}

/** The part of an MCP server record (`/api/mcp`) an "All tools" binding is read against. */
export interface AllToolsMcpRecord {
  key: string;
  tools?: ReadonlyArray<{ name: string }>;
  disabledTools?: readonly string[];
}

/**
 * The bindings with every `*` replaced by the names its source has now, as the runtime binds them: a tool's actions,
 * an MCP server's tools without the ones switched off on it. A `*` whose source is not in the records names nothing.
 * For the screens that list the agent's tools one by one (approvals, the loop's tool settings, the kinds).
 */
export function expandAllToolBindings<T extends { source?: string; sourceKey?: string; toolNames?: string[] }>(
  bindings: readonly T[],
  tools: ReadonlyArray<AllToolsToolRecord> | undefined,
  mcpServers: ReadonlyArray<AllToolsMcpRecord> | undefined,
): T[] {
  return bindings.map((binding) => {
    if (!bindsAllTools(binding)) return binding;
    let names: string[] = [];
    if (binding.source === 'mcp') {
      const server = mcpServers?.find((candidate) => candidate.key === binding.sourceKey);
      const disabled = new Set(server?.disabledTools ?? []);
      names = (server?.tools ?? []).map((tool) => tool.name).filter((name) => !disabled.has(name));
    } else if (binding.source === 'tool' || binding.source === undefined) {
      const record = tools?.find((candidate) => candidate.key === binding.sourceKey);
      names = (record?.actions ?? []).map((action) => action.key);
    }
    return { ...binding, toolNames: names };
  });
}

/** For a count that has no source records: the tools named, and the sources bound with all their tools. */
export function boundToolSummary(bindings: ReadonlyArray<{ toolNames?: string[] }> | undefined): { named: number; allSources: number } {
  let named = 0;
  let allSources = 0;
  for (const binding of bindings ?? []) {
    if (bindsAllTools(binding)) allSources += 1;
    else named += binding.toolNames?.length ?? 0;
  }
  return { named, allSources };
}
