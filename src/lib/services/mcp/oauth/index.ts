/**
 * OAuth 2.0 for remote MCP upstreams (`upstreamAuth.type: 'oauth2'`): the server names a workspace OAuth app
 * (Settings → OAuth apps, lib/services/oauth) and how its calls use it; whose connection a call uses (owner.ts); the
 * token provider the tool calls use (resolver.ts); and connecting, on top of the registry's sign-in (connect.ts).
 * Discovery reads the server's authorization server, for its settings or a client registered for it.
 */
export * from './config';
export * from './discovery';
export * from './owner';
export * from './resolver';
export * from './connect';
export { listMcpOAuthAppChoices, type McpOAuthAppChoice } from './settings';
