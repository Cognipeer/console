/**
 * Workload authorization grants (WAG, draft-carleton-workload-authz-grant): the names both halves use.
 *
 * A WAG is a short-lived JWT a Workload Identity Provider (an agent platform) signs for one of its agents. The agent
 * presents it to an authorization server with the RFC 7523 JWT bearer grant and gets an access token back: no client
 * registration, no client secret, no long-lived shared key. The JWT carries `typ: oauth-wag+jwt`, which no other JWT
 * of its issuer may use, and the server advertises the grant profile in its RFC 8414 metadata.
 *
 * Console plays both parts:
 *   - authorization server (inbound, `workloadAuthorizationServer.ts`): agents of a trusted platform exchange their
 *     grant for a Console access token and call the client API (MCP gateway, agents, A2A) with it. Which platforms
 *     are trusted, and with what permissions, is set per API token (`workloadTrust.ts`).
 *   - workload identity provider (outbound, `workloadGrantIssuer.ts`): Console signs grants for its own agents and
 *     exchanges them at the authorization server of an MCP server or a connected agent that accepts them.
 *
 * Pure: no imports, safe in any bundle.
 */

/** The `typ` header of a workload authorization grant. */
export const WAG_JWT_TYPE = 'oauth-wag+jwt';

/** The grant type a WAG is presented with (RFC 7523). */
export const JWT_BEARER_GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

/** The grant profile an authorization server that accepts WAGs lists in `authorization_grant_profiles_supported`. */
export const WAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:wag';

/** The upstream auth type (MCP servers, connected agents) that authenticates with a WAG Console signs. */
export const WORKLOAD_GRANT_AUTH_TYPE = 'workload_grant' as const;

/** Where to read about the grant (error_uri, screens). */
export const WAG_SPEC_URL = 'https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/';
