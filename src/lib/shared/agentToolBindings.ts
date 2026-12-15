/**
 * "All tools" in an agent's tool binding: `toolNames: ['*']` binds every tool its source has when a run starts,
 * instead of the ones named. It follows the source: a tool the MCP server, connector or OpenAPI tool gains later is
 * bound too, one it loses is gone, and one switched off on the MCP server is left out. It applies to the `mcp` and
 * `tool` sources; a `system` or `flow` binding names its tools.
 *
 * Pure (no imports): the agent editor, validation, the runtime and the code export read it the same way.
 */

/** The tool name that, in a binding's `toolNames`, stands for every tool of the source. */
export const ALL_SOURCE_TOOLS = '*';

/** The binding takes every tool of its source (`*` among its names; any other name next to it changes nothing). */
export function bindsAllTools(binding: { toolNames?: readonly string[] | null } | null | undefined): boolean {
    return Array.isArray(binding?.toolNames) && binding.toolNames.includes(ALL_SOURCE_TOOLS);
}

/**
 * The names the binding takes, given the source's tools: all of them for `*`, else the names it lists (whether or not
 * the source still has them; callers that care check that themselves).
 */
export function boundToolNamesOf(
    binding: { toolNames?: readonly string[] | null } | null | undefined,
    sourceToolNames: readonly string[],
): string[] {
    if (bindsAllTools(binding)) return [...sourceToolNames];
    return [...(binding?.toolNames ?? [])];
}
