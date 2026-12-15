/**
 * A change counter per workspace for its MCP servers, kept in this process.
 *
 * Anything that keeps a copy of what servers hold for a while (the public MCP hub catalog is the one that does today)
 * puts this number into its key, and the code that saves a server bumps it: a server that was revoked, hidden or
 * switched to token access is then no longer served from a copy made before the change, on this node, at once. Other
 * nodes keep their own copy until it expires (the cache's TTL): a counter in memory cannot reach them.
 *
 * A leaf of the community edition: the services that save servers import it, and so may code that only ships in the
 * enterprise edition (the hub catalog cache). It imports nothing.
 *
 * The counter is global and only ever grows, so a workspace that has never been bumped reads 0 and a bumped one always
 * reads a number no earlier read could have seen.
 */

/** Workspace database name -> the value of the global counter at its last bump. */
const lastBump = new Map<string, number>();
let counter = 0;

/** Call after a server of the workspace was created, changed, refreshed or deleted. */
export function bumpMcpServerRevision(tenantDbName: string): void {
  if (!tenantDbName) return;
  counter += 1;
  lastBump.set(tenantDbName, counter);
}

/** The workspace's current revision: part of the key of anything cached from its servers. */
export function mcpServerRevision(tenantDbName: string): number {
  return lastBump.get(tenantDbName) ?? 0;
}
