/**
 * The `workloadGrant` namespace: workload authorization grants (draft-carleton-workload-authz-grant), both ways.
 *  - the "Workload grant" upstream auth option of MCP servers and connected agents (lib/oauth/workloadGrantClient.ts);
 *  - the "Trusted workloads" section of an API token, which lets agents of another platform exchange their grants for
 *    this token's access (lib/iam/workloadTrust.ts).
 * Turkish counterpart in workloadGrant.tr.ts must keep the same keys.
 */

export const workloadGrantEn = {
  optionLabel: 'Workload grant',
  summary:
    'Cognipeer signs a short-lived workload authorization grant for the agent making each call (ES256, valid one minute) and exchanges it at the server\'s authorization server for an access token. No secret and no client registration are stored here: the authorization server trusts Cognipeer\'s issuer instead.',
  registerHint: 'Register this issuer with the server\'s authorization server; it verifies each grant against the key set.',
  issuer: 'Issuer',
  jwks: 'Key set (JWKS)',
  subject: 'Agent identifiers',
  authorizationServer: 'Authorization server',
  authorizationServerHint: 'Its issuer identifier. Leave empty to discover it from the server when you save (RFC 9728 protected resource metadata); it is then stored, and calls never ask the server again.',
  resource: 'Resource',
  resourceHint: 'RFC 8707 resource indicator: the server\'s address, or a parent of it on the same host. Leave empty to use the one the server publishes, else its URL.',
  adminOnly: 'Only administrators of this service can choose this: Console signs grants for agents and sends the access tokens it gets to this address.',
  scope: 'Scope',
  scopeHint: 'Space-separated; optional.',
  audTenant: 'Tenant at the authorization server',
  audTenantHint: 'Sent as aud_tenant, for an authorization server that serves several tenants; optional.',
  learnMore: 'About workload authorization grants',

  // ── Trusted workloads (an API token) ──
  trustTitle: 'Trusted workloads',
  trustDescription:
    'Let agents of another platform (Claude Managed Agents, Claude in Slack, your own identity provider…) call the client API with this token\'s access without holding the token: they exchange a workload authorization grant their platform signs for a short-lived access token.',
  trustEnabled: 'Accept workload grants for this token',
  trustIssuer: 'Grant issuer',
  trustIssuerHint: 'The iss of the grants, exactly (https). Claude in Slack: https://identity.anthropic.com/agents.',
  trustKeys: 'Verification keys',
  trustKeysDiscovery: 'Discover (OpenID configuration of the issuer)',
  trustKeysJwksUrl: 'JWKS URL',
  trustKeysPem: 'Public key (PEM)',
  trustJwksUrl: 'JWKS URL',
  trustPem: 'Public key (PEM)',
  trustAlgorithms: 'Algorithms',
  trustTenant: 'Required tenant claim',
  trustTenantHint: 'For an issuer shared by many organizations: the tenant (e.g. your Claude organization ID) grants must carry. Required for a shared issuer.',
  trustAudTenant: 'Required aud_tenant claim',
  trustSubjects: 'Allowed agents (sub)',
  trustSubjectsHint: 'One per line, exact or ending in * (prefix). Leave empty to accept every agent of the issuer and tenant.',
  trustScopes: 'Allowed scopes',
  trustScopesHint: 'Space-separated parts of the client API the agent may call: mcp, agents, a2a, chat… or one resource, e.g. mcp:crm. A grant may ask for fewer, never more, and calls outside the granted scope are refused. Empty: the token\'s own permissions decide.',
  trustAccessTokenLifetime: 'Access token lifetime (seconds)',
  trustMaxGrantLifetime: 'Longest grant accepted (seconds)',
  trustClockSkew: 'Clock skew (seconds)',
  trustSingleUse: 'Each grant can be used once',
  trustEndpointTitle: 'Give these to the platform that runs the agents',
  trustIssuerOfConsole: 'Authorization server (issuer)',
  trustTokenEndpoint: 'Token endpoint',
  trustMetadata: 'Authorization server metadata',
  trustClientApi: 'Client API base URL',
  trustMcpTemplate: 'MCP URL template',
  trustSave: 'Save',
  trustRemove: 'Remove',
  trustSaved: 'Trusted workloads saved',
  trustRemoved: 'Trusted workloads removed',
  trustLoadFailed: 'Could not load the trusted workloads',
  trustSaveFailed: 'Could not save the trusted workloads',
  trustUserTokenRequired: 'This token requires a user token on each call, which a workload cannot send. Turn that off first.',
  trustNotPinned: 'Pin a tenant claim or at least one agent: otherwise every agent of this issuer may use the token.',
  trustAllowAnyAgent: 'This issuer signs for our organization only: every agent of it may use this token',
  trustChangesEndTokens: 'Every saved change immediately ends the access tokens issued through this trust.',
  copy: 'Copy',
  copied: 'Copied',
};
