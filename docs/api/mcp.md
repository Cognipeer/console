# MCP Servers API

Connect to external MCP (Model Context Protocol) servers and execute tools through the gateway. The gateway acts as an MCP proxy, supporting both direct execution and the full MCP protocol via SSE transport.

## Direct Tool Execution

### List Server Tools

```
GET /api/client/v1/mcp/:serverKey/execute
```

Returns MCP server metadata and its available tools.

#### Path Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `serverKey` | string | Yes | MCP server key |

#### Response

```json
{
  "server": {
    "key": "tavily-search",
    "name": "Tavily Search",
    "status": "active",
    "totalRequests": 42,
    "createdAt": "2026-01-20T12:00:00.000Z"
  },
  "tools": [
    {
      "name": "search",
      "description": "Search the web using Tavily",
      "inputSchema": {
        "type": "object",
        "properties": {
          "query": { "type": "string" }
        },
        "required": ["query"]
      }
    }
  ]
}
```

### Execute Tool

```
POST /api/client/v1/mcp/:serverKey/execute
```

Execute a specific tool on the MCP server.

#### Request

```json
{
  "tool": "search",
  "arguments": {
    "query": "latest AI news"
  }
}
```

#### Parameters

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `tool` | string | Yes | Name of the tool to execute |
| `arguments` | object | No | Tool arguments (default: `{}`) |

`tool` must be a tool the server lists — a name from `tools/list`, or the tool's original name if it has been renamed. Any other name is rejected, and so is a tool the server has disabled. After a server's upstream adds tools, refresh the server's tools so they are listed.

For servers built from an OpenAPI spec, the arguments are matched against the operation. Only parameters the operation declares are sent upstream; other argument names are ignored. Path parameters are required, must be non-empty strings or numbers, and cannot be relative path segments (`.` or `..`, also when percent-encoded) or contain control characters. The request always goes to the configured upstream base URL, under the operation's path.

#### Response

```json
{
  "result": {
    "results": [
      { "title": "...", "url": "...", "content": "..." }
    ]
  },
  "metadata": {
    "tool": "search",
    "server": "tavily-search",
    "latencyMs": 1523
  }
}
```

## MCP Protocol (SSE Transport)

The gateway implements the MCP protocol specification (version `2024-11-05`) over SSE transport, allowing standard MCP clients to connect.

### Open SSE Stream

```
GET /api/client/v1/mcp/:serverKey/sse
```

Opens a Server-Sent Events stream. The server sends an `endpoint` event containing the path the client should POST JSON-RPC messages to.

#### Response Headers

```
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
X-Mcp-Session-Id: <session-id>
```

#### Initial Event

```
event: endpoint
data: /api/client/v1/mcp/tavily-search/message?sessionId=abc-123
```

`data` is always a path, never an absolute URL. MCP clients resolve it against the URL they opened the
stream on, so it is right whatever hostname they used to reach the gateway; it does not depend on
`APP_URL` or on the request's `Host` and `X-Forwarded-*` headers.

By default the gateway keeps a stream open with a `: keepalive` comment every 25 seconds, closes one that has
received no message for 30 minutes, and refuses a new one — `429` or `503`, with a `Retry-After`
header and a JSON body — when its limits on open streams are reached (see
[configuration](../guide/configuration.md#mcp-gateway)).

### Send JSON-RPC Message

```
POST /api/client/v1/mcp/:serverKey/message?sessionId=<id>
```

Send MCP JSON-RPC messages. Responses are pushed through the SSE stream when a session is active, or returned directly in the HTTP body for stateless mode.

A `sessionId` must be one the gateway issued to the same API token for the same server, and, when the
token acts for a person ([Acting for a user](/guide/authentication#acting-for-a-user)), to the same person. Any other
value — an unknown id, one whose stream has ended, one another token or another person opened — is answered `404` with
JSON-RPC error `-32001` (`Session not found`). A session opened on an older node during a rolling upgrade can be refused
the same way; the client opens a new stream. The body must be a JSON object; anything else is
answered `400` with `-32600` (or `-32700` when it is not JSON at all).

#### Supported Methods

| Method | Description |
|--------|-------------|
| `initialize` | Initialize MCP session (returns capabilities and server info) |
| `notifications/initialized` | Client acknowledgment (no response) |
| `ping` | Health check |
| `tools/list` | List available tools with schemas |
| `tools/call` | Execute a tool by name with arguments |

### Initialize

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {}
}
```

**Response:**

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2024-11-05",
    "capabilities": {
      "tools": { "listChanged": false }
    },
    "serverInfo": {
      "name": "cognipeer-mcp-gateway",
      "version": "1.0.0"
    }
  }
}
```

### List Tools (JSON-RPC)

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/list"
}
```

**Response:**

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "result": {
    "tools": [
      {
        "name": "search",
        "description": "Search the web",
        "inputSchema": { "type": "object", "properties": { "query": { "type": "string" } } },
        "annotations": {
          "title": "search",
          "readOnlyHint": true,
          "destructiveHint": false,
          "idempotentHint": true,
          "openWorldHint": false
        }
      }
    ]
  }
}
```

Every tool is returned with a complete `annotations` block (`title`, `readOnlyHint`,
`destructiveHint`, `idempotentHint`, `openWorldHint`). Strict clients — OpenAI's MCP
connector among them — reject servers that omit these hints. Values come from the tool
definition when present; otherwise they are derived (read-only for `GET`/`HEAD` OpenAPI
operations, read-only for internal Knowledge Base / Agent Observability tools, for the
Browser tools that only observe the page and for the Sandbox file reads and listings, and the
conservative "not read-only, potentially destructive" default elsewhere).

To override a hint or reword a tool, open the MCP server's **Tools** tab in the dashboard
and use the row action, or `PATCH` the server directly:

```bash
curl -X PATCH "https://your-cognipeer-host/api/client/v1/mcp/<serverKey>" \
  -H "Authorization: Bearer cpeer_..." -H "Content-Type: application/json" \
  -d '{
        "toolAnnotations": {"search": {"readOnlyHint": true, "openWorldHint": false}},
        "toolDescriptions": {"search": "Search the product handbook and return matching passages."}
      }'
```

For a remote or stdio server, the hints the server declares itself are trusted only after
an admin turns on `trustServerHints` (`PATCH {"trustServerHints": true}`, needs admin-level
`mcp` permission; turning it off needs write). Until then `readOnlyHint: true`,
`destructiveHint: false` and `openWorldHint: false` coming from the server are ignored in
`tools/list` and in agent approval, so a tool resolves as a write unless you override it as
above. New servers start with it off; a server created before the setting existed keeps
working as before. Changing the server's address, package, runtime or arguments turns it off
again; env values, the execution mode and the remote transport keep it.

A per-tool override (`toolAnnotations`, or **Mark read-only** in the Tools tab) needs only
write access, as before: it is your own decision about one tool you have looked at, not trust
in everything the server says about its tools.

Both maps are stored per server and survive tool rediscovery. Send `null` for a tool
(`{"toolAnnotations":{"search":null}}`) to drop its override and go back to the discovered
definition. Description overrides also apply everywhere else the tool is surfaced —
the tools REST endpoints and agents that use this server.

### Call Tool (JSON-RPC)

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "search",
    "arguments": { "query": "AI news" }
  }
}
```

**Response:**

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [
      { "type": "text", "text": "{ ... search results ... }" }
    ],
    "isError": false
  }
}
```

A call that fails upstream is answered with a result whose `isError` is `true` and whose text says
what failed. A call the gateway rejects as malformed — a tool the server does not list, a missing
or invalid argument — is answered with JSON-RPC error `-32602` instead.

### Error Codes

| Code | Meaning |
|------|---------|
| -32700 | Parse error (invalid JSON) |
| -32600 | Invalid request (missing method) |
| -32601 | Method not found |
| -32602 | Invalid params |
| -32001 | MCP server not found, or (message endpoint) session not found |
| -32002 | MCP server disabled |
| -32603 | Internal error |

## Stateless Mode

If no `sessionId` query parameter is provided to the message endpoint, responses are returned directly in the HTTP body instead of being pushed through SSE. This is useful for simple integrations that don't need persistent sessions.

```bash
curl -X POST https://gateway.example.com/api/client/v1/mcp/tavily-search/message \
  -H "Authorization: Bearer cpeer_your_token" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}'
```

## Connecting Claude and other single-header clients

Some MCP clients cannot send `Authorization: Bearer <token>`. They offer one field for a credential and send it in a request header. Claude's custom connectors are an example (**API key**, then **Send as**). **Header authentication** lets such a client call an MCP server of this gateway. It is off by default, it is switched on per server, and `Authorization: Bearer` keeps working on every server whatever the setting.

Claude can also send its API key as `Authorization: Bearer <key>` (**Send as → Authorization: Bearer**), which needs no setting on the server. Use header authentication when the client has to send another header name, or when it should use a connector secret instead of an API token.

### Turn it on for a server

The setting is `exposure.headerAuth` on the server: a switch and the name of the header. In the dashboard use the **Header authentication** switch on the create screen, or the card of the same name on the server's **Security** tab. With the API, send `exposure.headerAuth` when you create or update the server (an API token with `write` permission on the `mcp` service):

```bash
curl -X PATCH "https://your-cognipeer-host/api/client/v1/mcp/<serverKey>" \
  -H "Authorization: Bearer cpeer_..." -H "Content-Type: application/json" \
  -d '{"exposure": {"headerAuth": {"enabled": true, "headerName": "X-API-Key"}}}'
```

| `exposure` field | Description |
|------------------|-------------|
| `protocols` | `streamable-http`, `sse`, or both (default). |
| `accessMode` | `token` (default) or `public`. |
| `headerAuth` | `{ "enabled": boolean, "headerName": string }`. Off when absent. `null` clears the setting. |

- **The header name** is chosen per server and is the same for both kinds of credential below. It has 1 to 64 characters: letters, digits and hyphens, starting and ending with a letter or digit (no underscore, because many reverse proxies drop such headers). Names are compared without regard to case.
- **Reserved names** cannot be used (switching header authentication on with one is refused with `400`): `Authorization` (it already works with `Bearer`), cookies and other credential headers, headers that HTTP itself defines (`Host`, `Origin`, `User-Agent`, `Content-*`, `Accept*`, `If-*`, `Sec-*`, `Via`, `Forwarded`, …), headers a proxy or load balancer sets or logs (`X-Forwarded-*`, `X-Real-IP`, `X-Request-Id`, `traceparent`, …), headers the platform reads or sets (`X-Tenant-*`, `X-User-*`, `X-Cpr-*`, `X-Mcp-*`, `X-Cognipeer-*`, …) and headers MCP clients send themselves (`Mcp-Session-Id`, `Mcp-Protocol-Version`, `Last-Event-ID`, `Anthropic-*`). A name that becomes reserved after it was saved stops working.
- **Switching it on** needs a usable name (`400` otherwise). Leaving `headerName` out re-enables the name the server remembers. **Switching it off** (`"enabled": false`) refuses both kinds of credential at once, remembers the name and keeps a connector secret; switching it on again restores them. `null` clears the setting: the name is forgotten and the connector secret is removed. Because switching it on makes a kept connector secret usable again, an update that does so needs admin-level `mcp` permission while the server keeps a secret (also moving a public server back to `accessMode: "token"` with header authentication on): `403`, `code: "mcp_admin_required"`, `field: "exposure.headerAuth"` or `"exposure.accessMode"`, see [Errors on create and edit](#errors-on-create-and-edit). Switching it off, and switching it on for a server with no stored secret, need write access.
- **Claude accepts only approved header names.** According to Claude's documentation, standard names such as `x-api-key` and `x-auth-token` work for every connector; any other name has to be approved by Anthropic first, and Claude refuses to save a connector whose name is not approved. See [Claude: add a connector](https://claude.com/docs/connectors/custom/remote-mcp).

### What the client sends

The header carries the **credential itself, with no `Bearer` or other prefix**. Claude sends the value exactly as it was entered, so enter the token or secret alone. There are two kinds of credential, with different addresses:

| | API token in the header | Connector secret |
|---|---|---|
| Address | `/api/client/v1/mcp/<serverKey>/sse` (or `/message`) | `/api/public/mcp/connect/<tenantId>/<serverId>/sse` (or `/message`) |
| Header value | A Cognipeer API token that is limited to exactly this server and to the MCP service | A secret of the server's own, typed or generated in the dashboard |
| The call runs as | The token's owner, with the token as the actor | A *connector*: no person, no IAM evaluation, no access list |
| Set up in | **API Tokens**, then the server's **Security** tab | The server's **Security** tab, card **Connector secret** |
| Works for | Any server the token may call | Not for public servers (their public address takes no credential), servers that run a browser or a sandbox, or servers that belong to an agent |

The dashboard shows the exact address and copy-paste lines on the server's **Usage** tab (**Connect from Claude**) and on its **Security** tab. `tenantId` is the workspace id and `serverId` the server's `id`.

Both addresses accept the three MCP protocol routes only: `POST …/message`, `POST …/sse` and `GET …/sse`. The `execute` routes, the management routes (create, update, delete, refresh tools) and the MCP hub catalog keep requiring `Authorization: Bearer` and do not read the custom header.

#### API token in the header

Create a dedicated API token for the connector: limited to this MCP server (`allowedMcpServerIds`) and restricted to the MCP service (`servicePermissions`), with an expiry and, if the client's addresses are known, an IP allowlist (see [IP allowlists](/guide/authentication#ip-allowlists)).

In the dashboard, open **Settings → API Tokens**, create a token, pick the one server under **MCP servers** and switch on **Limit this token to the MCP service**. The switch appears once a server is picked, is off by default and sends `servicePermissions: {"mcp": "write"}`; the token's **Service scope** then reads "MCP service only (Write)". Like any token scope it is capped at what the token's owner may do, so an owner without `write` on the `mcp` service gets a lower level, which the summary shows (tool calls need `write`). With the API, send the same fields to `POST /api/tokens`:

```bash
curl -X POST https://your-cognipeer-host/api/tokens \
  -H "Content-Type: application/json" --cookie "token=..." \
  -d '{"label": "claude-connector", "expiresInDays": 90, "allowedMcpServerIds": ["<serverId>"], "servicePermissions": {"mcp": "write"}}'
```

Send the token in the header:

```bash
curl -N -H "X-API-Key: cpeer_..." \
  https://your-cognipeer-host/api/client/v1/mcp/<serverKey>/sse
```

- The token **must be limited to exactly this server and to the MCP service**: `allowedMcpServerIds` names this one server, and `servicePermissions` is set and grants nothing on any service other than `mcp` (calls need `mcp` at `write`). A token that is not is refused with `403` and `{"error": "...", "code": "mcp_header_token_not_scoped"}`, because a credential pasted into a connector is shared by everyone who uses it, and a token without a scope would also open everything else its owner may use. This is the only answer that says anything about why a request was refused. It is given only to a caller that already presented a valid token, on an enabled server, in the right header, and whose token may use that server. A token limited to another server, or one that cannot reach this server at all, gets the usual `401 Invalid API token`, so the answer says nothing about servers the token has no business with. A token that is exactly as narrow as required passes this check and is then treated as for a Bearer call: if the server's access list does not allow its owner, the answer is the same JSON-RPC `MCP server not found` error.
- If a request carries an `Authorization` value, that value is used and the custom header is not read.
- Only one header may hold an API token. A header whose value does not look like an API token, or a request with more than one header that does, is not taken as a credential: the request has none and gets the usual `401`.
- The header is read before authentication and moved into `Authorization` inside the gateway, so everything after it (the token's scope, project and IP allowlist, the owner's permissions, the server's access list, rate limits and quotas) is exactly what a Bearer call meets.

#### Connector secret

A connector secret is for a client that should not hold an API token. It works only on this server's connector address and nowhere else. Create it on the server's **Security** tab (header authentication must be on and saved first):

- **Generate** makes `cpmcp_` followed by 256 random bits (base64url), shown **once**; copy it into the client straight away. It cannot be read again.
- **Type your own**: 12 to 256 printable ASCII characters (keyboard characters only, no space at either end). A typed secret is never shown again, not even in part. A weak choice (very few different characters, the server's name or the workspace's name, a very common value or a plain pattern) is **refused unless you confirm it**: the dashboard shows the reasons as you type and asks you to tick **Use this value anyway**; the API answers `400` with `code: "weak_header_secret"` until the request carries `"acceptWeak": true` (see [Managing the connector secret](#managing-the-connector-secret-dashboard-api)). A generated secret is never affected. The audit row of a confirmed weak secret records only that a weak value was accepted.
- **An API token is never a connector secret.** A typed value that is a Cognipeer API token (`cpeer_...`), or contains one, is always refused, even with `acceptWeak`: the API answers `400` with `code: "header_secret_is_api_token"`, the dashboard shows the reason as you type, and nothing is stored, logged or echoed.
- The secret is stored as a keyed hash (HMAC-SHA256, bound to the workspace, the server and the secret's generation), never in clear. The key is derived from `PROVIDER_ENCRYPTION_SECRET`: **keep that value stable.** Changing it makes every stored connector secret stop matching, although the dashboard still shows it as set; replace them.

```bash
curl -X POST "https://your-cognipeer-host/api/public/mcp/connect/<tenantId>/<serverId>/message" \
  -H "X-API-Key: cpmcp_..." -H "Content-Type: application/json" \
  -d '{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}'
```

- A connector has no person behind it. The logs show the caller as `connector`; the server's access list and your IAM policies do not apply, so **the secret is the access decision**. A request that carries `X-Cognipeer-User-Token` is refused with `400` and `code: "user_token_not_supported"`, and a tool whose upstream credential is tied to a person (Console identity) has nobody to act for and is refused, as on a public endpoint.
- A connector address shares the guards of the public MCP endpoints (`MCP_PUBLIC_*` in [configuration](../guide/configuration.md#public-endpoints)). Before the credential is checked: the browser-origin check and JSON bodies only (`415` otherwise). The address-wide request rate that precedes a public address is not applied here, because it counts every request, so a caller without the secret could use up the allowance of another address and turn a client with the right secret away. After the credential is checked: the per-address and per-endpoint request rates, a cap on tool calls in flight per workspace, tool arguments held to the tool's schema, failed tool calls reported without the upstream's text, and smaller request-log payloads.
- An open stream is bound to the secret that opened it. After a replace or a revoke a message into a stream opened with the old secret is answered `404` (`Session not found`), even from a client that already holds the new secret: open a new stream.

### What a refused request looks like

| Where | Situation | Answer |
|-------|-----------|--------|
| API token | The server has header authentication off, expects another header name, or the key matches no server in the token's project | `401 {"error": "Invalid API token"}`, the same body as for a bad token |
| API token | The token is valid, may use this server, but is not limited to exactly this server and to the MCP service | `403`, `code: "mcp_header_token_not_scoped"` |
| API token | The token is limited to another server, or it cannot reach this server (no `mcp` access, or the server's access list does not allow its owner) | `401 {"error": "Invalid API token"}` (never the `403`, so nothing says whether the server exists) |
| API token | The lookup of the server failed | `503` |
| Connector | Header missing or wrong, no secret set, header authentication off, unknown workspace or server, disabled server, public server, a server that runs a browser or a sandbox | `401 {"error": "Invalid API token"}` (identical in every case) |
| Connector | Too many failed attempts: more than 20 a minute from one address (across all connector addresses), or more than 60 a minute for one server | `429 {"error": "Rate limit exceeded"}` with `Retry-After` |
| Connector | The lookup itself failed | `503` with `Retry-After` |

The reason for a refusal never reaches the caller: it is written to the audit row and to one throttled warning in the gateway log. Only failed attempts are counted for the ceilings, and a request that carries the right secret is never turned away by them. The ceilings count the client address the gateway resolves, so behind a reverse proxy list it in `TRUSTED_PROXIES`.

### Rotation and revocation

- **API token**: create a new token limited to the server, update the connector, then delete the old token (see [API Token Authentication](/guide/authentication#api-token-authentication)). Tokens can expire, and a tenant policy may cap their lifetime: the connector needs a new key when it does.
- **Connector secret**: set a new one (**Replace secret**). The generation advances and one secret is active. With an overlap (`graceSeconds`, 0 to 86 400, default 0 = the old secret stops at once) the previous secret keeps working until the time ends, then is ignored; at most one previous secret is kept. **Revoke** is immediate on every node, and removes a secret in an overlap window too. Nothing is cached.
- Claude does not let you edit the authentication of a connector after it was added: remove the connector and add it again with the new value. Use an overlap so that nothing fails in between.
- Switching header authentication off refuses both credentials at once. Deleting the server removes its secret.
- An SSE stream that is already open is only a channel: every message that can run something is a new `POST`, which is checked again each time. A stream that was opened with the custom header is not re-checked when the server's setting changes, so it ends when it idles out (`MCP_SSE_IDLE_TIMEOUT_MS`) or the client closes it; the next message into it is refused if the setting no longer allows the header. Tool calls already running finish, as when an API token is deleted.

### Managing the connector secret (dashboard API)

These routes belong to the dashboard API and use the signed-in session, not an API token. They are project-scoped like the other `/api/mcp/:id` routes.

| Route | Needs | Description |
|-------|-------|-------------|
| `POST /api/mcp/:id/header-secret` | `mcp` admin | Set the secret, or replace it. |
| `DELETE /api/mcp/:id/header-secret` | `mcp` write | Revoke it. Idempotent. |
| `GET /api/mcp/:id` | as before | The payload gains `headerSecret`. A caller with read access only gets it without `length`, `setBy` and `hint`. |

```json
{ "mode": "generate", "graceSeconds": 3600 }
```

`mode` is `generate`, or `custom` with `"value": "<the secret>"`; `graceSeconds` (optional) applies when replacing. `acceptWeak` (optional boolean, `custom` only in effect) confirms a typed value that has weak shapes: without `true` such a value is refused with `400`, `code: "weak_header_secret"` and `warnings` (the codes below), and nothing is stored. Any `acceptWeak` that is not a boolean is `400` on the field `acceptWeak`. The answer is `201` for the first secret and `200` for a replace, with `Cache-Control: no-store`:

```json
{
  "headerSecret": {
    "set": true,
    "source": "generated",
    "hint": "x7Qa",
    "length": 49,
    "generation": 2,
    "setAt": "2026-12-07T09:30:00.000Z",
    "setBy": "665f0c1d2a3b4c5d6e7f8001",
    "previousValidUntil": "2026-12-07T10:30:00.000Z"
  },
  "value": "cpmcp_...",
  "warnings": []
}
```

`value` is present only for `generate`, only in this answer. `warnings` (a confirmed typed secret only) lists the weak shapes that were accepted: `low_variety`, `context` and `common`. `hint` (the last four characters) exists only for a generated secret, and only in what a caller with `mcp` write access sees. `GET /api/mcp/:id` returns `headerSecret` as `{ "set": false }` or the same status object, never the value. A caller who holds `mcp` read access but not write gets the status without `length`, `setBy` and `hint` (`set`, `source`, `generation`, `setAt` and `previousValidUntil` remain). `DELETE` answers `200 {"success": true, "revoked": boolean}`.

| Status | Meaning |
|--------|---------|
| 400 | `code: "invalid_header_secret"` with `field` (`mode`, `value`, `graceSeconds` or `acceptWeak`): the value is too short, too long, has characters outside printable ASCII or a space at either end, the overlap is out of range, or `acceptWeak` is not a boolean |
| 400 | `code: "header_secret_is_api_token"` with `field: "value"`: the typed value is a Cognipeer API token or contains one. A hard refusal that `acceptWeak` cannot override; the value is never echoed |
| 400 | `code: "weak_header_secret"` with `warnings` (`low_variety`, `context`, `common`): a typed value with weak shapes that the request did not confirm with `"acceptWeak": true`. It is decided after the checks of the server's state, so a server that cannot take a secret answers `409` first |
| 403 | The permission gate refuses: setting or replacing needs `mcp` admin, revoking needs `mcp` write |
| 404 | No such server in the project, or one that belongs to an agent |
| 409 | `header_auth_required` (switch header authentication on and save it first), `header_secret_unsupported` (a public server, or one that runs a browser or a sandbox) or `header_secret_changed` (someone else replaced the secret meanwhile: reload and retry) |

### Audit and logs

- Changing the setting is recorded like any other change to the server's `exposure` (the switch and the name; there is no secret in it).
- Setting, replacing and revoking a secret write the audit actions `header_secret_set`, `header_secret_rotate` and `header_secret_revoke`, with the source (`generated` or `custom`), the generation, the length, for a generated secret its last four characters and, when a weak typed value was confirmed, `weakAccepted: true` (the fact only, never why). A refused connector request writes `header_secret_denied` for a known server, at most one row per server every 5 minutes, with the reason (`missing`, `mismatch`, `no_secret`, `disabled`, `unsupported` or `rate_limited`), the number of attempts and the client address. Never in any row: the value, its hash, or a character of a typed secret.
- An API token call that came through the header has `authChannel: "header"` and `authHeader: "<lower-case name>"` in the metadata of its API audit row, and, when the gateway refused it for the header's sake, `authRefusal` (`server_not_found`, `not_enabled`, `name_mismatch`, `server_not_reachable`, `token_not_scoped` or `route_not_gated`). That is where to look when Claude shows `401` or `403`.
- A tool call in the server's request log carries `_credential` in its request payload: `{ "channel": "header", "header": "<name>" }` for an API token, and for a connector `callerType: "connector"` with `{ "channel": "header", "kind": "server_secret", "header": "<name>", "generation": 2 }`. Names and numbers only.

### Things to know

- **A shared credential is not a person.** Everyone who uses the connector shares one credential. Calls made with an API token are attributed to the token's owner and token in the logs and in usage; calls made with a connector secret are attributed to `connector`. If each person must be identified or limited on their own, use OAuth or an application that signs its own users in ([Acting for a user](/guide/authentication#acting-for-a-user)). Use a dedicated credential for each connector, with an expiry, so that a leak is one revoke.
- **Logs and credentials.** The gateway takes the header out of the request before anything else reads it, never forwards it to an upstream and never logs or stores it. Generated secrets (`cpmcp_…`) and API tokens (`cpeer_…`) are also masked wherever they turn up in a log line or a stored payload, whatever the field is called, see [Logger](/guide/core-logger#credential-shaped-values). A **typed** secret has no recognisable shape and cannot be found that way: its protection is that the header is dropped in place and travels no further. What happens outside the gateway is not under its control: do not add the header to the access-log format of an ingress, load balancer or WAF, and terminate TLS before any layer that logs headers.
- **Reaching the gateway.** Claude connects from Anthropic's own infrastructure, so the gateway must be reachable from the public internet on port 443; Anthropic publishes the [address ranges](https://platform.claude.com/docs/en/api/ip-addresses) it connects from, which an API token's IP allowlist can use. An allowlist matches the address the gateway can vouch for, so behind a reverse proxy set `TRUSTED_PROXIES`, otherwise every caller looks like the proxy.
- **Transports.** Claude's documentation says that an address ending in `/sse` selects the older SSE transport (which it describes as being deprecated in favour of Streamable HTTP), that its dialog may offer an **Advanced → Transport** setting to change that, and that it sends the configured request headers on every request. The gateway answers both transports on both addresses: `GET …/sse` opens an SSE stream, and a `POST` to `…/sse` or `…/message` without a `sessionId` is Streamable HTTP. Both are on by default; a client that uses a protocol the server's `exposure.protocols` leaves out is refused with `403`. Check the behaviour of the Claude version you use against its documentation.

### Claude Code and other clients

Claude Code adds a header with `--header` (short form `-H`):

```bash
claude mcp add --transport http my-server \
  https://your-cognipeer-host/api/client/v1/mcp/<serverKey>/sse \
  --header "X-API-Key: cpeer_..."
```

In Claude (claude.ai and the desktop app) add a custom connector (**Customize → Connectors → + Add → Add custom connector**; on Team and Enterprise plans an Owner adds it under **Organization settings → Connectors**), enter the address, choose **API key**, enter the credential and under **Send as** choose **Custom header** with the header name of the server. If the dialog shows **Request headers** instead, add the header there and enter the same value. Any other MCP client that can send one custom header uses the same values.

### Updating `exposure`

An update that names only some `exposure` fields **keeps the stored values of the others**. A body with `{"exposure": {"protocols": ["sse"]}}` changes the protocols and leaves the access mode and header authentication as they are. Earlier versions replaced the whole object, which reset the access mode to `token` and so made a public server token-protected without anyone asking. A field that is sent is applied as before (an access mode other than `public` is `token`; protocols with no valid entry mean both). On **create**, a field that is left out takes its default: both protocols, `token`, header authentication off.

## Creating and editing servers

Servers are saved with `POST /api/client/v1/mcp` and `PATCH /api/client/v1/mcp/{serverKey}` (an API token with `write` permission on `mcp`) and, in the dashboard, with `POST /api/mcp` and `PATCH /api/mcp/{id}` (the signed-in session). Both surfaces apply the same rules. Who may create or change what is summarised in [Security: MCP servers](/guide/security#mcp-servers); this section lists what the API answers.

### Addresses and who sees them

The remote URL (`remoteConfig.url`), the upstream base URL (`upstreamBaseUrl`), the server addresses of an OpenAPI document (`servers[].url` in `openApiSpec`) and the stdio arguments (`stdioConfig.args`) of a server can carry a credential, so what a caller gets back depends on their level:

- A caller with `mcp` **read** access and no write access (a token whose own scope reads only included) sees them **masked** in `GET /api/mcp`, `GET /api/mcp/{id}` and `GET /api/client/v1/mcp/{serverKey}/execute`. Scheme, host, port, path, parameter names and flag names stay; the credential parts are replaced by `••••••`.
- A caller with **write** or admin access, and the workspace owner, sees what is stored. The answers of `POST`, `PATCH` and `refresh-tools` carry the stored values to the caller who just wrote them.
- The MCP monitor and the export of an agent manifest always show masked values.
- When the policy engine cannot say whether the caller may edit, those reads answer `503 authorization_unavailable` and show nothing in full.

```json
{ "remoteConfig": { "url": "https://mcp.example.com/sse?region=eu&api_key=••••••", "transport": "sse" } }
```

Masked: the password of the user info, query values named like a secret (`api_key`, `token`, `sig`, …) or shaped like one, path segments that follow such a word or look like a token, the value of a flag such as `--api-key` (also as `--api-key=value`), header-like arguments (`Authorization: …`) and the credentials inside a connection string. Ordinary values such as `?region=eu` or `?page=2` stay. The rule prefers hiding too much, so a value such as `--auth-url <value>` is hidden as well. Keep credentials in the server's authentication settings or environment values (stored sealed, never shown) and use an address or an argument for one only when the upstream gives you no other way.

**A masked value is never saved.** `POST` and `PATCH` on both surfaces answer `400` when `remoteConfig.url`, `upstreamBaseUrl`, an entry of `stdioConfig.args` or the `servers` of `openApiSpec` contain the placeholder, and store nothing:

```json
{
  "error": "The value of remoteConfig.url contains the mask placeholder: it was hidden for display and cannot be saved. Enter the full value, or leave the field out to keep the stored one.",
  "code": "masked_locator",
  "field": "remoteConfig.url"
}
```

`field` is `remoteConfig.url`, `upstreamBaseUrl`, `stdioConfig.args` or `openApiSpec`. Send only the fields you change: a field that is left out keeps its stored value. A masked stdio **environment** value (the display of a stored secret) is a different case and still means "keep the stored value".

### Errors on create and edit

| Status | Body | When |
|--------|------|------|
| 400 | `{ error, code: "masked_locator", field }` | An address or argument that carries the mask placeholder (above). |
| 400 | `{ error }` | A composite names a member that does not exist (or is another agent's or person's own server), or that the caller may not use ([access lists](/guide/authorization#access-lists-on-mcp-servers)): one text for all of them, `Member server "<id>" does not exist, or you may not use it.` |
| 403 | `{ error }` | A stdio server in subprocess mode, or an edit that sends its stdio configuration, needs admin-level `mcp` permission. The text names it. |
| 403 | `{ error, type: "sandbox_write_required", code: "sandbox_write_required", field }` | A stdio server in sandbox mode (`field: "stdioConfig"`) or a server on a sandbox provider (`field: "internalConfig"`) needs write access to Sandbox in the project. |
| 403 | `{ error, type: "mcp_admin_required", code: "mcp_admin_required", field: "internalConfig" }` | A server on the `browser` provider needs admin-level `mcp` permission (dashboard and hub routes; a token cannot send an internal configuration). |
| 403 | `{ error, type: "mcp_admin_required", code: "mcp_admin_required", field: "toolAnnotations" }` | A per-tool marking that asks for less caution (read-only, non-destructive or closed-world where the tool was not) needs admin-level `mcp` permission. Marking with more caution is a plain write. |
| 403 | `{ error, type: "mcp_admin_required", code: "mcp_admin_required", field: "exposure.headerAuth" \| "exposure.accessMode" }` | Making header authentication effective while the server keeps a connector secret needs admin-level `mcp` permission ([above](#turn-it-on-for-a-server)). |
| 403 | `{ error, type: "mcp_admin_required", code: "mcp_admin_required", field: "toolChangePolicy" }` | Switching the tool change policy to `notify` (what an upstream sends later takes effect with no review) needs admin-level `mcp` permission. Switching back to `approve` is a plain write. |
| 403 | `{ error, type: "mcp_admin_required", code: "mcp_admin_required", field: "toolReview" }` | Approving a tool definition or an instructions text that the scan or a guardrail rated high, or approving in the same request as an edit that changes what the server lists or selects a guardrail, needs admin-level `mcp` permission ([Reviewing what an upstream sends](#reviewing-what-an-upstream-sends)). |
| 403 | `{ error }` | Public exposure, and trusting the server's own hints, need admin-level `mcp` permission (unchanged). |
| 400 | `{ error }` | A custom public path (`endpointSlug`) that is set or changed needs at least 12 characters (letters, numbers, hyphens); the text starts `Custom path must be`. A path stored earlier keeps working and can be saved again unchanged. |
| 400 | `{ error }` | A stdio package that is not an exact version, or that is not on the installation's allow-list, when a server is created or its package or runtime is changed ([Stdio (subprocess) servers](/guide/configuration#stdio-subprocess-servers)). The text names the edit that fixes it. A server saved earlier with an unpinned package can still be edited in other ways, but stops when it runs until the package is pinned. Nothing is stored. |
| 503 | `{ error, code: "authorization_unavailable", decisionId }` and `Retry-After` | The policy engine could not decide one of the questions above. Nothing is stored. |

```json
{
  "error": "Marking a tool as read-only, non-destructive or closed-world, where it was not, requires elevated \"mcp\" permission (admin level). Marking a tool with more caution needs write access.",
  "type": "mcp_admin_required",
  "code": "mcp_admin_required",
  "field": "toolAnnotations"
}
```

A refusal is decided before anything is discovered, started or stored. `POST /api/client/v1/mcp` answers `503`, not `500`, when the engine cannot decide. Existing servers keep working: a capability is asked when a server is saved with a launch setting, not when it is called.

### Playground and composite servers

- `POST /api/mcp/{id}/execute` (the playground) answers `403` to a person who may not use the server, administrators and the workspace owner included: `{ error, code: "forbidden", message, service: "mcp", required: "read", decisionId }`. The check is made before the call is audited or logged. `503` when it cannot be decided.
- A call on a composite server (the playground, `POST /api/client/v1/mcp/{serverKey}/execute`) answers `403` with `Member server access refused: …` when the person behind the call may not use the member that owns the tool; the member is not run. A call made for no one (public endpoint, connector address, system caller) is not checked against member lists. See [Access lists on MCP servers](/guide/authorization#access-lists-on-mcp-servers).

### Reviewing what an upstream sends

A remote, OpenAPI or stdio server's tool definitions, and the `instructions` text of a remote server, come from a third party. While the server's `toolChangePolicy` is `approve` (the default), a definition that is new or has changed, and an instructions text that has changed, wait for a decision: the tool is not offered and the text is not forwarded to clients until someone approves it. Under `notify` changes are accepted without a hold, except a definition or text the scan rates high, which always waits. The server view carries what waits (`toolReview` per tool, `instructionsReview` for the text: `{ reason, hash, detectedAt, chars, findings, text? }`). See [Reviewing what an upstream sends](/guide/security#reviewing-what-an-upstream-sends).

Decisions are sent with the other fields of `PATCH /api/mcp/{id}` or `PATCH /api/client/v1/mcp/{serverKey}`:

```json
{
  "toolReview": {
    "approve": [{ "name": "search", "hash": "9f2c..." }],
    "reject": ["delete_all"],
    "instructions": { "decision": "approve", "hash": "41b7..." }
  }
}
```

An entry is a tool name or `{ "name", "hash" }`; the `hash` is the one the reviewer was shown, so a decision made on something that changed again meanwhile is refused with `400` (`The definition of "search" changed since it was shown. Review it again.`, or `The instructions changed since they were shown. Review them again.`). A malformed body is `400` too. Rejecting and approving a new or changed entry on its own need `mcp` write access; the cases that need admin access are listed in the table above (`field: "toolReview"`, `field: "toolChangePolicy"`). The same rules are applied again in the service, so a caller without admin access cannot decide, in one request, an entry that the same request put there. `503 authorization_unavailable` when the engine cannot decide.

The `instructions` text that waits is also checked with the server's definition guardrail when one is set; a block holds it like a scan-flagged text, and `findings` may then carry rules that start with `guardrail:`.

### Calls, request logs and the monitor

- **Call rate.** A server with no rate-limit rules of its own is held to a default number of calls per minute for each caller ([configuration](/guide/configuration#tool-lists-and-the-default-call-rate)). On the REST routes (`POST …/execute`) a call over the limit is answered `429` with `Retry-After`; on the MCP protocol routes it is a failed tool result whose text starts `Rate limit reached`.
- **Error text.** The text an upstream server sends in a failed result or a JSON-RPC error is returned after the prefix `Upstream error: `, so it cannot be mistaken for one of the gateway's own refusals (`Blocked by guardrail`, `Rate limit reached`, `OAuth sign-in required`, a disabled, unreviewed or unknown tool). A stdio server's stderr is not part of a tool-call error; it is kept in the masked log, and shown to the person who saves, refreshes or tests the server.
- **Request logs of a per-person server.** `GET /api/mcp/monitor` (`recentLogs`), `GET /api/mcp/{id}` with `includeLogs`, and `GET /api/mcp/{id}/logs` return, for a server where each person connects with their own account (and for a composite with such a member), the content of another person's call only to that person and to `mcp` admins. Other readers get the row with `restricted: true` and `personal: true`, `requestPayload: { "tool": "…", "arguments": { "omitted": true, "reason": "personal" } }`, `responsePayload: { "omitted": true, "reason": "personal" }` and no `errorMessage`.
- **Monitor entries.** Each server entry of `GET /api/mcp/monitor` carries `guardrail: { bound: boolean, mode: "off" | "monitor" | "enforce", key?: string, resolved: boolean }`: whether a guardrail checks the server's calls, in which mode, and whether the guardrail it names still exists.
- **Audit.** `recentAudit` in the monitor and `GET /api/mcp/audit` are readable at `mcp` read level, like the project's other MCP views; the values in them are masked. A row's `metadata` may hold `requestId`, `gate` (`mcp.write` or `mcp.admin`: the level the route asked) and `peerAddress` (the address the authorization decisions used; `ipAddress` is the forwarded address a caller can choose). Rows of an MCP hub (`serverKey` `hub:<key>`) carry a `changes` list (name, description, status, exposure, members added and removed). See [Audit](/guide/security#audit).

### Default result check

A server created with `POST /api/mcp` or `POST /api/client/v1/mcp` from a remote, stdio or OpenAPI source and **no** `guardrail` in the body is bound to a default result check, and the answer shows it: `"guardrail": { "mode": "monitor", "guardrailKey": "mcp-result-check-default" }`. The guardrail is made once for the workspace from the *Injection in tool results* template, in monitor mode; it records findings and never blocks or rewrites a result. The create audit row's `changes.guardrail.to` carries `default: true`. Send `"guardrail": { "mode": "off" }` to create the server without it, or name another guardrail. Existing servers are not changed.

### MCP hubs (Enterprise)

- `GET /api/client/v1/mcp/hubs`, `…/hubs/{hubKey}`, `…/servers` and `…/servers/{serverKey}` list and describe only the servers the token may reach (its `allowedMcpServerIds` limit, and the server's access list for the token's owner). Other members answer as if the hub did not hold them (`404 Server not found in hub` on detail), and `serverCount` counts the visible ones. When access cannot be decided the answer is `503 authorization_unavailable`, also on the hub list, which counts members.
- `POST /api/mcp/hubs` and `PATCH /api/mcp/hubs/{id}` (dashboard): making a hub public (`exposure.accessMode: "public"`, on create or when switching a hub to it) needs admin-level `mcp` permission. The refusal is `403 { "error": "Serving an MCP hub at its public URL requires elevated \"mcp\" permission (admin level)." }`, `503` when the engine cannot decide. Saving a hub that is already public, moving a hub away from public and every other hub edit need write access only.
- `GET /api/mcp/hubs/{id}` lists the internal instances a person could add (`availableInternalInstances`) only for a caller who could add them: `mcp` write, plus Sandbox write for a sandbox instance, `mcp` admin for the browser, and read access to the module for the knowledge base or traces instances. Everyone else gets an empty list (`503 authorization_unavailable` when the engine cannot decide). A change to a server shows in the public hub catalog on the same node at once; other nodes refresh their copy every 30 seconds.
- `POST /api/mcp/hubs/{id}/attach-internal` creates the internal server when the hub does not have one yet, and asks for it what creating the server asks: Sandbox write for a sandbox provider and admin-level `mcp` permission for the browser provider, with the `403` bodies above. Attaching a server that already exists asks nothing extra.

## Errors

| Status | Description |
|--------|-------------|
| 400 | Missing `tool` field, a body that is not a JSON object, a tool the server does not list, invalid arguments, or invalid JSON-RPC; an `exposure.headerAuth` that is malformed or has a name that cannot be used; on a connector address, a request that carries `X-Cognipeer-User-Token` (`user_token_not_supported`); on create and update, a masked address or argument (`code: "masked_locator"`) |
| 401 | Invalid API token. On a connector address every refusal is this same answer |
| 403 | MCP server is disabled, or the protocol is turned off for it. An API token sent in the server's custom header that is not limited to this server and to the MCP service: `code: "mcp_header_token_not_scoped"`. A capability the caller lacks on create or update (`code: "mcp_admin_required"` or `"sandbox_write_required"`, see [above](#errors-on-create-and-edit)). A person who may not use the server or a member of a composite |
| 404 | MCP server not found (also a server the token's owner may not use), or unknown session |
| 429 / 503 | Too many open SSE streams (`GET …/sse`); retry after the `Retry-After` interval. On a connector address: `429` after too many failed attempts, `503` when the lookup failed. `503` with `code: "authorization_unavailable"` when the policy engine could not decide (retry) |
| 500 | Internal server error |
| 502 | Upstream tool execution failed |
