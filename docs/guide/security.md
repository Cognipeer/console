# Security

Security in Cognipeer Console has two parts:

- hardening the running system,
- and handling vulnerabilities responsibly in the public repository.

## Public Vulnerability Reporting

Do not open public GitHub issues for security vulnerabilities.

Use GitHub's private vulnerability reporting flow for the repository when it is enabled. If private reporting is temporarily unavailable, contact the maintainers through private repository-owner channels instead of disclosing details publicly.

The root [SECURITY.md](https://github.com/Cognipeer/console/blob/main/SECURITY.md) file is the canonical policy.

## Default Hardening Expectations

Before you run Cognipeer Console outside local development, do the following:

- set a strong `JWT_SECRET`,
- set `PROVIDER_ENCRYPTION_SECRET` to its own random value of at least 32 characters, different from `JWT_SECRET` (production refuses to start without it),
- keep `.env.local` and runtime secrets out of version control,
- review CORS settings before exposing `/api/client/*` endpoints to browsers,
- use HTTPS and trusted ingress or reverse proxies, and list them in `TRUSTED_PROXIES` so IP allowlists and IP rules see the real client address,
- decide whether [stdio (subprocess) MCP servers](#stdio-and-sandbox-servers) may run on the host (`MCP_STDIO_ENABLED`, on by default for self-hosted installs),
- separate dev, staging, and production credentials.

## Access Control

One policy engine decides every request of every workspace. Roles, per-user and group permissions, project member permissions and API token scopes are turned into decisions by built-in policies that custom policies cannot cross; a request the engine cannot decide is refused (`503`), never allowed. The workspace owner can always repair the policies. See [Authorization](/guide/authorization), and [Upgrading to the policy engine](/guide/upgrading-to-the-policy-engine) before moving an existing installation.

## Secret Handling

- Commit only `.env.example`.
- Never commit `.env.local`, cloud credentials, API keys, TLS private keys, or provider secrets.
- Avoid logging request or response bodies unless you intentionally accept the sensitivity tradeoff.
- Prefer secret managers or platform-managed secret injection for production deployments.
- An MCP server's [header authentication](/api/mcp#connecting-claude-and-other-single-header-clients) gives a client that cannot send `Authorization: Bearer` a shared credential (an API token limited to that server and to the MCP service, or the server's own connector secret): use one dedicated credential per connector, with an expiry. Connector secrets are stored as a keyed hash derived from `PROVIDER_ENCRYPTION_SECRET`, so keep that value stable.
- Keep the header an MCP server names for header authentication out of the access-log format of an ingress, load balancer or WAF, and terminate TLS before any layer that logs headers. The gateway never logs or forwards the header; what runs in front of it is not under its control.

## Multi-Tenant Safety

Tenant isolation is a core security boundary.

- Always derive tenant identity from trusted auth context.
- Always switch to the correct tenant database before tenant-scoped operations.
- Never accept raw client-supplied tenant identifiers without server-side validation.
- Treat provider credentials and file storage metadata as tenant-scoped assets.

See [Multi-Tenancy](/guide/multi-tenancy) and [Authentication](/guide/authentication).

## MCP Servers

An MCP server lets the gateway call another host, start a process or run code for whoever may use it. This section lists what the gateway enforces for MCP servers, so that you can judge what else your installation needs. Where it helps, a risk is named after the OWASP MCP Top 10 (2025, v0.1 beta).

### Who may create or change what

Every route that saves a server goes through one check in the MCP service: the dashboard, `POST` and `PATCH /api/client/v1/mcp`, an agent import that creates servers, and attaching an internal service to an MCP hub. The answer is the same whichever way the request came in (OWASP MCP02, MCP07).

| What the server does | Needed to create it, or to change how it starts |
|---|---|
| Calls a remote MCP server, an OpenAPI upstream, another internal service, or other servers (a composite) | Write access to `mcp`. A composite also needs use access to every member, see [Access lists on MCP servers](/guide/authorization#access-lists-on-mcp-servers). |
| Starts a stdio package as a **subprocess** of the gateway | Admin-level `mcp` permission. |
| Serves a **browser** (internal provider `browser`) | Admin-level `mcp` permission. |
| Runs a stdio package in a **sandbox**, or serves a sandbox (internal providers `sandbox`, `sandbox-instance`) (Enterprise) | Write access to Sandbox in the project, which is the `sandbox` administrator level. |
| Is served at its public URL (`exposure.accessMode: "public"`), or moves its public path | Admin-level `mcp` permission. |

An edit asks again only when it sends a launch setting: a stdio configuration (in sandbox mode only when the launch changes) or an internal configuration for one of the providers above. Other settings of an existing server ask nothing, and servers that exist keep running: nothing is re-checked when they are called. A refusal is `403`, a question the policy engine cannot answer is `503 authorization_unavailable`, and nothing is stored in either case; the bodies are in [MCP Servers API](/api/mcp#errors-on-create-and-edit).

An agent import follows the same rules: a document that creates MCP servers needs `mcp` write and then the capability above for each server, checked before anything is created. A document whose servers are reused or skipped asks nothing of MCP.

Some edits of an existing server also need admin-level `mcp` permission, because they widen what the server lets through: trusting the server's own hints (`trustServerHints`), marking a tool read-only, non-destructive or closed-world where it was not (a per-tool annotation that asks for less caution; marking a tool with more caution is a plain write), making [header authentication](/api/mcp#connecting-claude-and-other-single-header-clients) effective while the server keeps a connector secret (switching it on, or moving a public server back to token access with it on), and the review decisions listed under [Reviewing what an upstream sends](#reviewing-what-an-upstream-sends) (switching the tool change policy to `notify`, approving what the scan flagged). Making an MCP hub public needs the same level. A person without that level sees the dashboard controls for these edits disabled with a reason; the service decides every request again.

A custom public path for a server (`endpointSlug`) needs at least 12 characters when it is set or changed (letters, digits and hyphens), because anyone who knows the URL of a public endpoint can call it. A path saved earlier keeps working and can be saved again unchanged; leave the field blank for a random 16-character path.

### Reviewing what an upstream sends

A remote or stdio MCP server, an OpenAPI source and the MCP tools of the Tools service are text from a third party: tool names, descriptions, input schemas and the server's `instructions` all reach the model (OWASP MCP03, MCP06). Console treats them as input to review, not as configuration.

- **Tool definitions are pinned.** When a definition is approved its hash is stored. A definition that is new or that differs from the approved one is scanned (hidden and bidirectional characters, text that tells the model to ignore or conceal instructions, requests for local files, and the like) and, under the default tool change policy `approve`, **waits for review**: it is not offered to clients or agents until someone approves it. A decision applies to the definition that was shown; one that changed in the meantime is refused and shown again. The policy `notify` accepts changes without a hold, but a definition the scan rates high always waits, also when an operator creates the server or edits its source.
- **The server's `instructions` get the same review.** A client may add them to the model's system prompt, so a text that differs from the approved one is held and not served by `initialize`, on the token route, the public route or a composite, until it is approved. The text served meanwhile is the last approved one (or none). Your own text in the **Instructions** field is yours and is always served first. A server stored before the review existed keeps the text it holds; a text the scan rates high waits even under `notify`.
- **What a reader of the review sees.** The reason (`new`, `changed` or `scan`), the length and the scan's findings; the waiting text itself only goes to people with write access.
- **Who decides.** Approving a new or a changed definition (or text) on its own, and rejecting any, need write access to `mcp`. Switching the policy to `notify`, approving what the scan rated high, and approving in the same request as an edit that changes what the server lists (its OpenAPI document, remote or stdio configuration, or definition guardrail) need admin-level `mcp` permission, on the dashboard and for an API token alike (`403`, `code: "mcp_admin_required"`, `field: "toolChangePolicy"` or `"toolReview"`). The service applies the same rule again when it saves a decision, so the route is not the only line.
- **The scan is a heuristic.** It reads the first 20,000 characters of a text and a bounded part of a schema; paraphrase and other languages can pass it. Review remains the primary control. What an upstream may bring in, and what is cut or flagged, is bounded at discovery: see [Tool lists and the default call rate](/guide/configuration#tool-lists-and-the-default-call-rate).
- **Overrides.** The description and name overrides an operator sets on a server's **Tools** tab apply wherever the tool is surfaced, including to agents that use the server. An operator's own text is not scanned.

A **definition guardrail** (the **Tool definition changes** setting on the **Security** tab) also checks definitions and the waiting `instructions` text with a guardrail of your choice. A text it blocks is held like one the scan flagged, and approving it needs admin-level `mcp` permission.

### Stdio and sandbox servers

A stdio server in **subprocess** mode is a process of the gateway's host under the gateway's own operating-system user. Console limits how it starts and which environment variables it inherits, but it does not confine it: it has that user's access to files and to the network (OWASP MCP05). The self-hosted default is on (`MCP_STDIO_ENABLED`), because creating such a server needs admin-level `mcp` permission and on an installation with one workspace those are your own administrators. Turn it off when the installation hosts parties that do not trust one another, or when the gateway's user can reach things a package must never see. [Stdio (subprocess) servers](/guide/configuration#stdio-subprocess-servers) lists the environment a process inherits (some of it can hold credentials), how packages are pinned and the limits.

What Console enforces around the package a stdio server runs (OWASP MCP04), for subprocess and sandbox servers alike:

- **An exact version, when the server runs.** A server whose package is `pkg`, `pkg@latest`, a range or a partial version stops with an error that names the edit that fixes it, not only when it is saved (`MCP_STDIO_ENFORCE_PIN_AT_RUN`, on by default; turn it off to keep servers saved before the rule running while you pin them).
- **A list of permitted packages**, if you set one (`MCP_STDIO_PACKAGE_ALLOWLIST`), checked when a server is saved and each time it runs.
- **A registry you choose.** `MCP_STDIO_NPM_REGISTRY` and `MCP_STDIO_PYTHON_INDEX_URL` are forced on every process, and a server's own registry and index settings are dropped.
- **A home and package cache of its own per workspace**, so workspaces on one host do not share the gateway user's tool configuration and cache (`MCP_STDIO_ISOLATE_HOME`, on by default).
- **The dependencies of the named package are neither pinned nor verified.** npm and uv resolve them at install time and offer no lock file or integrity check for `npx -y` or `uvx`. A package on the list can still pull in dependencies the list does not name. The control for that is a registry mirror you curate, which the registry lock makes enforceable; the mirror and what it lets through are infrastructure you operate.
- **A run ends completely.** The process runs in a group of its own and stopping a run stops the whole group. The error a caller gets for a failed tool call does not carry the process's standard error: it goes to the log, with secret values masked, and to the person who saves, refreshes or tests the server.

A stdio server in **sandbox** mode (Enterprise) runs in a sandbox container and keeps the package off the host. Its package is installed under the same guards as on the host: no install scripts (`npm_config_ignore_scripts`) and no source builds (`UV_NO_BUILD=1`), and neither the sandbox's environment nor the server's own `env` can switch them off (every other spelling of those names is dropped). A Python package that can only be installed by building it from source does not start, in a sandbox or on the host; prepare such a package in the sandbox template instead (OWASP MCP04).

A stdio server in sandbox mode runs **one persistent child for the server, shared by every caller** of it, with its files and environment. Users who must not share a process, its files or its environment should have separate servers (the create form says so for sandbox mode). A sandbox served over MCP in persistent mode is likewise one machine for all its callers (OWASP MCP10).

The environment values entered on a stdio server are stored sealed and never shown. The values the server was started with are also masked in what a caller gets back: tool results, error texts and the stderr tail read `[REDACTED]` where a value would appear (values under six characters are left alone).

### Outbound requests

Wherever the private-network guard applies (see [Outbound HTTP](/guide/configuration#outbound-http-ssrf-guard)), the guard resolves the host, checks every address it resolves to, and resolves it again right before connecting, so that the connection goes only to addresses it has validated (OWASP MCP05). If that second lookup fails or answers with no address, the request is refused (`dns_lookup_failed`, retryable) instead of being sent unpinned; the same holds for every redirect hop. Literal IP targets, hosts in `OUTBOUND_HTTP_ALLOWED_HOSTS` and a deployment that turns the guard off (`OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK=false`) are not pinned, as before. A transient resolver failure at that step now fails the request, where it used to be sent.

### What a reader sees

The address of a server, the arguments of a stdio server and the server addresses of an OpenAPI document can carry a credential. What a caller sees depends on their level (OWASP MCP01):

| Caller | Remote URL, upstream base URL, OpenAPI server addresses, stdio arguments | Connector secret status |
|---|---|---|
| `mcp` read access only (also a token whose own scope reads only) | Masked: the credential parts are `••••••`; scheme, host, port, path and names stay | `set`, `source`, `generation`, `setAt`, `previousValidUntil` |
| `mcp` write or admin, workspace owner | As stored | Adds `length`, `setBy` and, for a generated secret, `hint` (its last characters) |
| The MCP monitor, an exported agent manifest | Always masked | |

Upstream credentials, stdio environment values and runtime headers are never shown, at any level. A masked value cannot be saved back: create and update answer `400` with `code: "masked_locator"`. Put credentials in the server's authentication settings or environment values (both stored sealed) and use an address or an argument for one only when the upstream gives no other way. An agent manifest exported with `include=mcp` or `include=tools` carries masked addresses and arguments and no option exports them in clear; importing such a manifest cannot create a server or tool whose address was masked (`422`): reuse an existing one or skip it, then add it with its full address.

### Calls: limits, labels and checks

- **A default call rate (OWASP MCP08).** A server with no rate-limit rules of its own is held to `MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE` calls per minute for each caller and server (1200, which is 20 calls a second; `0` turns it off). Rules you set on the server replace it. Counting across replicas needs `RATE_LIMIT_PROVIDER=redis`. See [Tool lists and the default call rate](/guide/configuration#tool-lists-and-the-default-call-rate).
- **Upstream error text is labelled (OWASP MCP08).** The text an upstream server supplies in a failed result or a JSON-RPC error always follows the prefix `Upstream error: `, in results, the request log, the playground and to agents. Console's own refusals (`Blocked by guardrail`, `Rate limit reached`, `OAuth sign-in required`, a disabled, unreviewed or unknown tool) have fixed starts that upstream text can no longer imitate: a message that merely starts like one is logged as an `error` and counts in the server's health. The prefix marks where a text came from; it does not vet it, which is the job of a guardrail.
- **Results are checked by default on new servers (OWASP MCP06).** A new remote, stdio or OpenAPI server created without a `guardrail` is bound to a default result check: a workspace-wide guardrail made once from the *Injection in tool results* template (`mcp-result-check-default`), in **monitor** mode. It records hidden instructions and credentials in what a tool returns and never blocks or rewrites; findings show in the guardrail views. Choose another guardrail on the server, or `guardrail: { "mode": "off" }`, to change it. Existing servers are not changed. If the guardrail cannot be made, the server is created without one and a warning is logged.
- **An unchecked server is visible (OWASP MCP06).** The MCP monitor and the server header show whether a guardrail checks the server's calls and whether the guardrail it names still exists (`guardrail.bound`, `guardrail.resolved`). A server bound to a deleted guardrail logs one warning and its calls are not checked until the binding is fixed; that behaviour is unchanged, it is now visible.

### Who sees request logs

A server's request log keeps the arguments and the result of each call. On a server where each person connects with their own account (OAuth, connection mode `user`, or a composite with such a member), another person's arguments and result are shown only to the person who made the call and to administrators of `mcp`; every other reader with `mcp` read access still sees that the call happened (time, tool, status, duration, caller) with the content marked as withheld (`restricted: true`, `personal: true`). This holds in the monitor, on the server's logs tab and in `includeLogs`. A row that cannot be judged (an unreadable server, a deleted member) is withheld, never shown. Servers that run under a shared connection are unchanged: read level sees the content, and `MCP_LOG_*` and the retention policy bound how much is kept.

### Tokens and per-user connections

On an OAuth server whose connection mode is *per person*, a call made where no sign-in can be asked for (an API token, an MCP client, a messaging channel, an A2A call) runs with the account the call acts for: the owner of the token, or the person a delegating token acts for ([Acting for a user](/guide/authentication#acting-for-a-user)). That is by design, and it means a token can do what its owner's connected account can do on that server. To narrow it:

- limit the token to the servers it needs (`allowedMcpServerIds`) and to the MCP service;
- set `requireUserToken` on a token that lives inside an application that signs its users in, so a call without a verified person is refused and the owner is never the fallback;
- set `MCP_OAUTH_PERSON_CHANNELS=deny` ([Configuration](/guide/configuration#mcp-gateway)) to refuse such calls on per-person servers altogether, at the price of integrations that rely on the owner's connection;
- give the token a dedicated owner account, with only the connections that integration needs.

The token creation form says that a token with MCP access acts with its owner's account.

An SSE session opened with an API token is bound to the person as well as to the token: two people who use one application token through delegation cannot read each other's sessions. During a rolling upgrade a session opened on an older node and continued on a newer one answers `404` once and the client opens a new one.

### Agents that use MCP and Tools-service tools

- **Approval settings are per source.** The per-tool "Never ask" an owner saves for an MCP tool is keyed by server and tool (`<server key>/<tool>`). A setting saved earlier under the bare tool name still applies while only one source has a tool of that name; when two sources do (two servers, a server and a Tools-service action, or a tool Console builds itself), a bare "Never ask" is ignored for all of them until it is set per server (an "Always ask" entry and rules that block a call still apply). The Approvals screen marks such an entry *Shared name*. See [Approvals](/guide/agent-approvals#which-tools-ask).
- **Names do not collide silently.** When two sources have a tool of the same name, or a Tools-service action or MCP tool carries a name Console's own tools use, the model sees it as `<source key>__<name>` with the source's name in front of its description. Approval settings and guardrail policies keep matching the real name.
- **Memory written after outside content asks first.** After a tool of an outside source ran in a turn (a remote or stdio MCP server, an OpenAPI or Tools-service tool, web search or fetch, a browser), `memory_write` waits for a person in user, workspace and tenant scope, whatever the tool's own approval setting says; session scope is not held back. On a run nobody can answer it is refused. Facts the agent writes record the tools the turn used (`tool:<name>`, `outside_source`). The hold is part of tool approval: an agent with approval switched off, or a run set to `unattended: allow`, is not held (the tags are still written), and the record of a turn is not carried across an approval pause.
- **Saving an agent warns.** An agent that combines private data, content from outside and a way to send data out gets the warning `lethal_trifecta`, and a second, stronger one, `lethal_trifecta_unguarded`, when tool approval is off or every sending tool is set to run without approval. Neither blocks the save.
- **Tools-service tools have no per-person access list.** An MCP server or a skill can carry an access list that is asked for the person a run is made for; a Tools-service tool has none, so the agent owner's tool binding is the boundary: whoever may run the agent may use the tools bound to it. Use an MCP server with an access list where individual people must be kept apart.
- **When the access engine cannot answer** while a run is put together, a shared resource with an access list stays out of the run, and one without a list stays in unless `AUTHZ_SHARED_RESOURCE_ON_OUTAGE=closed` ([Configuration](/guide/configuration#network-authorization)).

### The Tools service

The Tools service (Agents > Tools) has its own review, limits and header policy for the tools it holds.

- **MCP tools are reviewed like MCP servers.** The actions an upstream server lists for a Tools-service MCP tool are approved when the tool is created, except a definition the scan rates high, which waits. After that, a definition the upstream adds or changes waits for approval: agents do not get the action and the test tab does not run it (`409`, `code: "tool_action_awaiting_review"`). Approve or reject each one in the tool's **Actions** tab or with `POST /api/tools/{id}/review`; a decision applies to the definition that was shown, and approving one the scan rated high needs the Tools admin level. A rejected action stays off until it is enabled. Tools saved earlier keep working: the first sync pins what they hold and later changes wait. Tools have no `notify` policy.
- **OpenAPI tools** read an upstream answer up to `MCP_UPSTREAM_MAX_RESPONSE_BYTES` (8 MiB by default) and refuse a larger one; the text of a failed answer is cut to 500 characters, and the credentials the call sent are masked before it is cut.
- **Caller headers.** A tool that accepts caller headers passes on only the header names it lists, and a policy that accepts them with no names cannot be saved. A tool saved earlier with "accept caller headers" and no names forwards nothing now (one warning is logged per tool). Connected agents are unchanged.
- The Tools service's request log records which agent and conversation made a call (`_agent`).

### Clusters

When a cluster routes an MCP call to another node, the job is sealed with the encryption secret, expires after 10 minutes and is refused when it is not sealed (OWASP MCP07, MCP01). All nodes must run the same version and the same `PROVIDER_ENCRYPTION_SECRET`, and Redis must be reachable only from the Console nodes with AUTH and TLS. See [Cluster](/guide/cluster#queue-layer).

### Audit

Changes to MCP servers are written to the server's audit log (OWASP MCP08). An update row records every setting that changes what a server runs, reaches or lets through: tool change policy, PII protection, runtime-header policy, tool annotations, descriptions (by length) and names, the public path, the settings of an internal service, the members of a composite, a stdio server's environment variable **names** (`envValuesChanged` names those whose value changed; a value is never written), and addresses and arguments (compared on the real values, so a rotated credential still leaves a row, and shown masked). A create row records what the server will run or call. Rows carry `actorType` (`user` or `api_token`) and, for a token, `apiTokenId` in `metadata`; rows written before this was recorded are masked when they are read, and nothing is migrated. Only `specFormat` is not audited (a parsing hint: the document and tools it changes are).

A row written during a request also carries, in `metadata`, `requestId` and `gate` (the `mcp` level the route asked, `mcp.write` or `mcp.admin`) so that it can be joined with the platform's security audit trail (an allowed decision has no id of its own), and `peerAddress`, the address the authorization decisions of the request used, next to `ipAddress`, which a caller behind a proxy can influence. Work outside a request (a schedule, a worker) has none of these. Rows of an MCP hub record a field diff like those of a server: name, description, status, exposure mode and the members added and removed.

**A configuration change is not lost silently (OWASP MCP08).** The rows of configuration changes (server create, update, refresh, review and delete, header secret set, rotate and revoke, hub changes, playground execution) are written after the change is stored and awaited, with up to three tries. A row that still cannot be written is logged once as the error event `mcp.audit.write_failed` (action, server key and who acted, never the row's content) and the request succeeds: the change is kept, and the platform's security audit trail is a second record. Alert on that event. A retry that succeeded logs the warning `mcp.audit.write_retried`. Tool-call request logs stay best-effort.

**Who can read it.** The audit list and the monitor's recent activity are readable at `mcp` read level: the project's audit trail is visible to everyone who can see the server, with values masked as above, which is why it carries names and lengths and never a secret. Request logs are a different class of data (see [Who sees request logs](#who-sees-request-logs)). The audit class has its own, longer retention than call telemetry ([Data retention](/guide/data-retention#the-audit-trail)).

Two limits to plan for: the address in a row is the one the gateway can vouch for, so behind a reverse proxy set `TRUSTED_PROXIES` ([Client address and TRUSTED_PROXIES](/guide/authorization#client-address-and-trusted-proxies)), and compare `peerAddress` with `ipAddress` when they differ; and a connector's refused attempts are logged on a best-effort basis, throttled to one row per server every 5 minutes.

### Dashboard transcripts and other rendered text

An agent's answer shown in the dashboard does not load a remote image by itself: an image of this app is shown as before, a remote one appears as a link that opens in a new tab. The connector guides and the narrative of a cost prescription follow the same rule.

### What this does not cover

- A subprocess is not isolated, see above. Package dependencies are resolved by npm and uv when the package is installed and are neither pinned nor verified by Console; use a registry mirror you curate.
- The results of an upstream's tools are text from that upstream. Definitions and `instructions` are scanned and held for review, and the default result check on new servers only observes; for a server that matters, bind a guardrail in enforce mode. The scan is a heuristic and review is the primary control.
- A policy rule on an action that no runtime check asks about (for example `mcp-server.call`, `tool.execute`, `rag-module.query`, `model.infer`) does not block anything. The policy editor labels such actions *Not checked at run time yet*, and the catalog marks them `enforced: false` ([Authorization](/guide/authorization#api)).
- The Governance inventory (Enterprise) counts the servers registered in the MCP hub and the servers the AI App Gateway or a connected source reported. A client that talks to a server directly, and servers owned by one person or one agent, are not counted. A server seen on the gateway is matched to a hub server by its name, or when it used at least three tools and all of them are that hub server's: the name is whatever the client calls the server, so a match is an inventory, not proof.
- Replay inside the 10-minute window of a sealed cluster job needs write access to the queue's Redis; keep it private.
- Stored credentials are encrypted under `PROVIDER_ENCRYPTION_SECRET`; reading still falls back to `JWT_SECRET` for payloads that earlier versions saved. To rotate the secret, use `PROVIDER_ENCRYPTION_SECRET_PREVIOUS` and save credentials again ([Rotating the encryption secret](/guide/configuration#rotating-the-encryption-secret)).

## Operational Checks

For self-hosted production deployments, verify at minimum:

- `/api/health/live` and `/api/health/ready` probes,
- structured logs without secret leakage,
- backup and restore for SQLite or MongoDB,
- dependency updates and vulnerability scanning,
- explicit incident-response ownership.

## Dependency and Image Remediation

Treat dependency and image remediation as a staged release workflow:

1. **Code dependencies:** Update direct and transitive runtime dependencies within supported version ranges. Verify document conversion, mail delivery, Fastify routes, and affected service contracts.
2. **Production dependency closure:** Keep build and test tooling out of the runner image. Before using a production-only install, move every runtime dependency, including TypeScript runtime tooling and Fastify plugins, into `dependencies`.
3. **Operating-system packages:** Rebuild from a current base image and apply available security package updates after all required OS packages are installed. Revalidate browser and process-launch capabilities.
4. **Runtime tool inventory:** Remove CLI tools from the runner image only after confirming that production workflows do not invoke them directly or indirectly.
5. **Workload separation:** Where browser automation has a materially different dependency footprint, evaluate a separate browser worker image instead of weakening the API image's runtime requirements.
6. **Verification and enforcement:** Rebuild both Community and Enterprise images, scan their immutable local or registry digests, and switch to enforcement only after the approved policy reports no fixable blocking findings. Track vendor-unfixed findings separately; do not hide them through permanent exceptions.

## Public Repo Hygiene

When the repository is public:

- keep CI running on pull requests,
- use dependency update automation,
- keep issue templates and contribution rules visible,
- review deployment files before publishing infrastructure-specific details,
- treat docs as part of the release surface.