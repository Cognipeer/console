# Workload authorization grants

A **workload authorization grant** (WAG, [draft-carleton-workload-authz-grant](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/))
lets an AI agent prove *which agent it is* to a service, without a client secret and without a client registration:
the platform that runs the agent signs a short-lived JWT about the agent, and the service's authorization server
exchanges it for an access token.

Cognipeer supports grants in both directions:

| Direction | What happens | Where you set it up |
| --- | --- | --- |
| **Inbound** | Agents of another platform (Claude Managed Agents, Claude in Slack, an identity provider of your own) call Cognipeer's client API, MCP gateway and A2A endpoints. | API token → **Trusted workloads** |
| **Outbound** | Cognipeer's agents call an MCP server or a connected agent that accepts workload grants. | MCP server or connected agent → upstream authentication **Workload grant** |

## Inbound: agents of other platforms call Cognipeer

### How it works

1. You trust an issuer on an **API token**. The token decides what the agents may do: its scope, project, MCP server
   restrictions, IP allowlist and expiry all apply.
2. The agent's platform signs a grant (`typ: oauth-wag+jwt`) with `aud` = your workspace's authorization server.
3. The agent sends it to the token endpoint and receives a short-lived access token (no refresh token).
4. The agent calls Cognipeer with `Authorization: Bearer <access token>`.

Nothing secret is shared: the agent never holds the API token.

### Set it up

Open **Settings → API tokens**, open a token and expand **Trusted workloads**:

| Setting | Meaning |
| --- | --- |
| Grant issuer | The `iss` of the grants, exactly. It must be `https`. |
| Verification keys | **Discover** reads `jwks_uri` from the issuer's OpenID configuration; or a **JWKS URL**; or a **public key (PEM)**. |
| Algorithms | `ES256`, `RS256`. |
| Required tenant claim | For an issuer shared by many organizations: the `tenant` the grants must carry. |
| Required aud_tenant claim | For grants that name the tenant of the audience. |
| Allowed agents (`sub`) | One per line, exact or ending in `*` (a prefix). Empty: every agent of the issuer (and tenant). |
| Allowed scopes | The parts of the client API the agent may call (see below). A grant may ask for fewer, never more. Empty: the API token's own permissions decide. |
| Access token lifetime | 60 to 3600 seconds (default 600), never past the API token's own expiry. |
| Longest grant accepted | Grants valid for longer are refused (default 900 seconds). |
| Clock skew | Tolerance for `exp`, `iat` and `nbf` (default 60 seconds). |
| Single use | Each grant (`jti`) can be exchanged once (default on). Across the cluster when Console has a shared cache (Redis); per node without one. |

::: warning Pin a shared issuer
An issuer that signs for many organizations (for example Claude in Slack's shared issuer) must be pinned with a tenant
claim, an aud_tenant claim or an agent list. A switched-on trust that pins none of them is refused unless you confirm
that the issuer signs for your organization only (**every agent of this issuer may use this token**, `allowAnyAgent`).
:::

#### Scopes

A scope narrows what the access token may call, on top of the API token's own permissions and the `resource`:

| Scope | Allows |
| --- | --- |
| `<area>`, e.g. `mcp`, `agents`, `a2a`, `chat`, `rag` | `/api/client/v1/<area>/...` |
| `<area>:<key>`, e.g. `mcp:crm`, `agents:support` | `/api/client/v1/<area>/<key>/...` |

The areas are the first path segment of the client API (`a2a`, `agents`, `chat`, `embeddings`, `files`, `mcp`,
`messages`, `models`, `rag`, `responses`, `vector`, …); a trust can only list those. When the trust lists scopes, the
access token gets the ones the agent asked for (or all of them when it asked for none) and a call outside them is
refused with `401`. Scope words that name no area (an agent's `openid`, say) restrict nothing.

#### Changing a trust

The access token carries the revision of the trust it was issued through: **any** saved change to the trust (pins, keys,
scopes, lifetimes, switching it off), removing it, or revoking the token ends every access token issued before, at its
next call. Agents exchange a new grant.

A token that requires a user token on every call (`requireUserToken`) cannot trust workloads: a workload has no user
token to send.

The section shows the addresses to give to the platform that runs the agents:

| Address | Value |
| --- | --- |
| Authorization server (issuer) | `https://<cognipeer-host>/api/public/oauth/<tenantId>` |
| Token endpoint | `https://<cognipeer-host>/api/public/oauth/<tenantId>/token` |
| Metadata (RFC 8414) | `https://<cognipeer-host>/.well-known/oauth-authorization-server/api/public/oauth/<tenantId>` |
| Client API base URL | `https://<cognipeer-host>/api/t/<tenantId>/client/v1` |
| MCP URL | `https://<cognipeer-host>/api/t/<tenantId>/client/v1/mcp/<serverKey>/message` |

### Examples

**Claude in Slack.** Issuer `https://identity.anthropic.com/agents`, keys **Discover**, algorithm `ES256`, required
tenant claim = your Claude organization ID. Agents are identified as
`wimse://identity.anthropic.com/org/<org>/agent/<agent>`; list the ones you allow.

**Claude Managed Agents.** Use the issuer your organization's managed agents sign with (one per organization), keys
**Discover**, algorithm `ES256`. Its grants are short-lived (under a minute), well within the default limits.

### Exchanging a grant

```http
POST /api/public/oauth/<tenantId>/token
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer
&assertion=<grant>
&resource=https://<cognipeer-host>/api/t/<tenantId>/client/v1/mcp/<serverKey>
&scope=<optional>
```

```json
{ "access_token": "…", "token_type": "Bearer", "expires_in": 600 }
```

There is no client authentication and no `client_id`. The `resource` (RFC 8707) must be a client API URL of this
Cognipeer (`/api/t/<tenantId>/client/v1/...` of this workspace, or `/api/client/v1/...`), without a query; the access
token then works only for that path and below (for an MCP server, its `message`, `sse` and `execute` endpoints). Without
it the token works for the whole client API (within the API token's own limits and the granted scope).

Errors follow RFC 6749 §5.2: `invalid_grant`, `invalid_target` (a resource outside this workspace's client API),
`invalid_scope`, `invalid_request`, `unsupported_grant_type`; `temporarily_unavailable` (`503`, `Retry-After`) when the
issuer's keys cannot be read just now, or `429` when the trust is over its rate limit. Until the grant's signature is
verified, every refusal says the same thing (*this workspace does not accept this grant*), so the endpoint never tells
an unknown caller which issuers, tenants or agents a workspace trusts; the precise reason is in the audit log.

The endpoint is rate limited per client address, and per trust once a grant names a trusted issuer, so requests that name
no trusted issuer cannot use up a workspace's budget.

### Discovery for MCP clients

The tenant-qualified address `/api/t/<tenantId>/client/v1/...` serves the same API as `/api/client/v1/...`. An MCP
client that calls it without a token receives

```http
HTTP/1.1 401 Unauthorized
WWW-Authenticate: Bearer resource_metadata="https://<cognipeer-host>/.well-known/oauth-protected-resource/api/t/<tenantId>/client/v1/mcp/<serverKey>"
```

and the protected resource metadata (RFC 9728) names the workspace's authorization server, where it exchanges its grant.
API tokens keep working on both addresses; a token of another workspace is refused on a tenant-qualified address.

### Checks on every call

An access token is a short-lived stand-in for the API token, so every call checks again that:

- the API token still exists and is not expired or suspended, and its IP allowlist admits the caller;
- the trust is still there, enabled, unchanged since the token was issued, for the same issuer, and still allows the agent;
- the path is within the token's `resource` and its granted scope.

An access token is not refreshed and is not extended while a call runs: a long-lived stream (MCP `sse`) that has to
authenticate again after the token ended needs a new one.

### Audit

Every exchange that names a trusted issuer, accepted or refused, is recorded as `token.workload.exchange` (issuer,
agent, `jti`, resource, scope, and the precise reason of a refusal; at most 60 refusals a minute per workspace).
Requests that name no issuer the workspace trusts are not written to its log. An audited call made with an access
token (a change, or a refusal) records the issuer and the agent next to the API token. A successful MCP tool call
writes no audit row, and the MCP request logs show the API token's owner as its caller. Changes to the trust are recorded as `token.workload_trust.updated`.

## Outbound: Cognipeer's agents call other services

### How it works

For an MCP server or a connected agent set up for **Workload grant**, Cognipeer:

1. uses the authorization server stored with the connection. It is chosen when the connection is **saved**: the one you
   set, else the first `authorization_servers` entry of the server's protected resource metadata (RFC 9728), whose
   `resource` must be the server itself. The detail view shows it. A call never asks the server again, so a server that
   later names another authorization server cannot make Cognipeer fetch a token there and hand it over;
2. reads its metadata (RFC 8414) and checks that it accepts the JWT bearer grant;
3. signs a grant for the agent making the call (ES256, valid one minute, `aud` = that authorization server);
4. exchanges it for an access token (with `resource` and `scope` when set) and sends `Authorization: Bearer <access token>`.

The access token is reused until shortly before it ends; a token the server refuses (`401`) is forgotten and a new
grant is exchanged on the next call. Nothing secret is stored.

### Register Cognipeer at the authorization server

The authorization server must trust your workspace as an issuer. The settings screen shows:

| Value | |
| --- | --- |
| Issuer | `https://<cognipeer-host>/api/public/identity/<tenantId>` |
| Key set (JWKS) | `https://<cognipeer-host>/api/public/identity/<tenantId>/.well-known/jwks.json` |
| Discovery | `https://<cognipeer-host>/api/public/identity/<tenantId>/.well-known/openid-configuration` |

This is the same issuer as Cognipeer identity (the upstream auth option that sends a token for the person behind a
call); the grant keys (ES256) are published in the same key set as its identity keys (RS256). The two never stand in
for each other: a grant carries `typ: oauth-wag+jwt`, which an identity token never does, and Cognipeer itself refuses a
grant wherever it expects a statement about a person. An authorization server should check `typ` too.

**Rotating the grant key.** Owners and admins can rotate the workspace's grant signing key
(`POST /api/tokens/workload-grant-keys/rotate`; `GET /api/tokens/workload-grant-keys` lists the keys). The keys it
replaces stay published for a while (three keys at most) so grants signed a moment ago still verify; with
`{ "retirePrevious": true }` only the new key is published, for a key that leaked.

A grant carries these claims:

| Claim | Value |
| --- | --- |
| `iss` | The issuer above. |
| `sub` | `wimse://<cognipeer-host>/workspace/<tenantId>[/project/<projectId>]/agent/<agentKey>`; a call no agent makes (MCP Hub, the MCP gateway) uses `wimse://<cognipeer-host>/workspace/<tenantId>/console`. |
| `aud` | The authorization server's issuer identifier. |
| `iat`, `nbf`, `exp`, `jti` | One minute, single use. |
| `tenant` | The workspace id. |
| `agent_id`, `nickname` | The agent key, when an agent calls. |
| `project_id` | The agent's project, when it has one. |
| `platform` | `cognipeer`. |
| `scope`, `aud_tenant` | When the connection sets them. |

There is no person in a grant: the agent acts as itself. When the upstream must know the person behind a call, use
Cognipeer identity instead.

### Set it up

- **MCP server** (remote or OpenAPI): upstream authentication **Workload grant**. API: `upstreamAuth: { "type":
  "workload_grant", "workloadGrant": { … } }`.
- **Connected agent**: authentication **Workload grant**. API: `connection: { "authType": "workload_grant",
  "workloadGrant": { … } }`.

Choosing **Workload grant** - setting it, changing its settings, or moving the address of a server or agent that uses
it - takes **admin** access to MCP (MCP servers) or Agents (connected agents) in the project, like publishing an MCP
server at its public URL: Cognipeer signs grants for the workspace's agents and sends the access tokens to that address.
The same applies to imports and agent manifests.

All settings are optional:

| Setting | Meaning |
| --- | --- |
| `authorizationServer` | The authorization server's issuer identifier. Empty: discovered from the server (RFC 9728) when you save, then stored. |
| `resource` | The RFC 8707 resource sent with the token request: the server's URL or a parent of it on the same host, without a query. Empty: the one the server publishes, else its URL. |
| `scope` | Space-separated scopes asked for. |
| `audTenant` | Sent in the grant as `aud_tenant`, for an authorization server that serves several tenants. |

Agent manifests keep `workload_grant` and its settings (the stored authorization server included); importing one asks
for no credential.
