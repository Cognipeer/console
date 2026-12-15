/**
 * Where a person connects their own account to an MCP server — COMMUNITY (open-source) edition seam.
 *
 * When a call needs the person's own connection and nobody can ask them on the spot (an MCP client, a trigger, a
 * channel), they are sent a link. In the community edition that link is "My connections" on the Console. The
 * enterprise Portals module registers a resolver here that names a portal page instead (the person's own portal
 * whose assistants use the server, opened on "Connected accounts"), so a person who only ever uses a portal is never
 * sent to the Console. The resolver answers null when it knows no such portal; the caller then uses the Console page.
 *
 * Leaf module on purpose: nothing but types is imported, so the overlay registry can import it at load time without a
 * cycle, and it is a separate community file (NOT replaced by the overlay), so the `registry.ts` seam shape and
 * SEAM_CONTRACT_VERSION do not change because of it. Never read the registered value at module scope.
 */

export interface McpConnectLinkInput {
  tenantId: string;
  tenantDbName: string;
  /** The person whose own connection is missing. */
  userId: string;
  serverId: string;
}

/** A portal page where the person connects their account to the server, or null when there is none for them. */
export type McpConnectLinkResolver = (input: McpConnectLinkInput) => Promise<string | null>;

let resolver: McpConnectLinkResolver | null = null;

export function registerMcpConnectLinkResolver(fn: McpConnectLinkResolver): void {
  resolver = fn;
}

export function getMcpConnectLinkResolver(): McpConnectLinkResolver | null {
  return resolver;
}

/** Tests only: forget the registered resolver (the enterprise registry registers one when it loads). */
export function __resetMcpConnectLinkResolverForTests(): void {
  resolver = null;
}
