/**
 * Workspace OAuth apps (Settings → OAuth apps) and the connections made with them: one place where a workspace
 * administrator adds a client registration (Google, Microsoft Entra ID, Atlassian, GitHub, Salesforce or any OAuth 2.0
 * server) once, and one store of connections that MCP servers and connectors use through
 * {@link resolveOAuthAccessToken}.
 */
export * from './errors';
export * from './hosts';
export * from './scopes';
export * from './providers';
export { clientFingerprintOf, newClientRevision, secretHint } from './seal';
export * from './audit';
export * from './apps';
export * from './connections';
export { outboundOf } from './credential';
export * from './deployment';
export * from './dynamic';
export * from './flow';
export * from './resolver';
