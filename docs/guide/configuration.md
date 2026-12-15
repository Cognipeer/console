# Configuration

All application configuration is managed through the central `getConfig()` function in `src/lib/core/config.ts`. Environment variables are the default source, but the abstraction supports swapping to database-backed configuration.

> **Rule**: Never read `process.env` directly in application code. Always use `getConfig()`.

## Environment Variables Reference

### Required

| Variable | Description | Default |
|----------|-------------|---------|
| `JWT_SECRET` | Secret for JWT signing (min 32 chars) | — |
| `PROVIDER_ENCRYPTION_SECRET` | Key that encrypts provider credentials at rest (min 32 chars, must differ from `JWT_SECRET`) | — |

Both secrets are checked at startup; see [Validation](#validation).

### Database

| Variable | Description | Default |
|----------|-------------|----------|
| `DB_PROVIDER` | Database backend: `sqlite` or `mongodb` (`postgres` in the enterprise edition) | `sqlite` |
| `SQLITE_DATA_DIR` | Data directory for SQLite files | `./data` |
| `MONGODB_URI` | MongoDB connection string (required when `DB_PROVIDER=mongodb`) | — |
| `MAIN_DB_NAME` | Main database name | `console_main` |
| `MONGODB_MIN_POOL_SIZE` | Min connection pool size | `2` |
| `MONGODB_MAX_POOL_SIZE` | Max connection pool size | `10` |
| `MONGODB_CONNECT_TIMEOUT_MS` | Connection timeout | `10000` |
| `MONGODB_SOCKET_TIMEOUT_MS` | Socket timeout | `45000` |
| `MONGODB_SERVER_SELECTION_TIMEOUT_MS` | Server selection timeout | `30000` |
| `MONGODB_SINGLE_DATABASE` | Keep tenant collections in `MAIN_DB_NAME` instead of a separate `tenant_<slug>` database per tenant. A second tenant is refused in this mode. | `true` when [`DEPLOYMENT_MODE`](#deployment-mode) is `onprem` and `DB_PROVIDER=mongodb`, otherwise `false` |
| `DB_TENANT_SCOPE_MISMATCH` | What a switch to another tenant does inside code that already runs in a tenant scope (the scope's tenant keeps serving its queries): `warn` allows it and logs a rate-limited warning (the earlier behavior), `error` refuses the switch. `error` becomes the default in a later release. | `warn` |

### Deployment mode

| Variable | Description | Default |
|----------|-------------|---------|
| `DEPLOYMENT_MODE` | `saas` for the hosted multi-tenant service, `onprem` for an installation you run yourself. | `onprem` when `DB_PROVIDER=sqlite`, otherwise `saas` |

Only the exact values `saas` and `onprem` are read; anything else is ignored and the default applies. The default follows the database because SQLite is the self-hosted choice, so **an installation that uses MongoDB starts in `saas` mode unless you set `DEPLOYMENT_MODE=onprem`**. The Docker Compose file in the repository sets it to `onprem`.

What the mode changes:

| Area | `saas` | `onprem` |
|------|--------|----------|
| Endpoints of providers (model, embedding, image, speech, moderation, decision, file and vector providers, the hosts of a connection string included) | A private, loopback or link-local endpoint is refused. The one exception is a private network the operator has opened for the organization with [`PROVIDER_PRIVATE_NETWORKS`](#provider-private-networks); neither `OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK` nor `OUTBOUND_HTTP_ALLOWED_HOSTS` changes anything here. | Private and loopback endpoints are allowed, unless `OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK` is set to `true` explicitly. The `saas` rule then applies, with `PROVIDER_PRIVATE_NETWORKS` to open networks and `OUTBOUND_HTTP_ALLOWED_HOSTS` to list the hosts that stay allowed. |
| Options of a MongoDB connection string (GridFS and the MongoDB vector stores) | Certificate files (`tlsCAFile`, `tlsCertificateKeyFile`, `tlsCRLFile`) are refused, and so are the sign-in methods that use the identity of the server. | Available (the sign-in methods unless private networks are blocked explicitly). |
| `MONGODB_SINGLE_DATABASE` | Defaults to `false`: one database per tenant. | Defaults to `true` with MongoDB: one database for the whole installation. |
| Modules for self-hosted installations (for example LDAP) | Not available (`404`). | Available; they still need the enterprise license. |
| IAM engine statistics | This tenant's own counters. | Also the process-wide figures of the engine. |
| Support entry points | Shown only when the Support hand-off is fully configured (`SUPPORT_BASE_URL`, `SUPPORT_CRM_API_URL` and `SUPPORT_HANDOFF_SECRET`). | Also shown when only `SUPPORT_BASE_URL` is set; the link then opens the Support login. |

**Skip TLS verification** and plain `http://` endpoints of storage providers (S3-compatible storage, Amazon S3 with a custom endpoint, Azure Blob) do not depend on the mode: both are the provider's own choice on every deployment, and the address rules above still apply to them.

On an installation you run yourself, set `DEPLOYMENT_MODE=onprem` to use storage on your internal network (a MinIO on a private address, Azurite). On a hosted deployment the operator opens that network for your organization instead, as described under [Provider private networks](#provider-private-networks). See [Files](/guide/files#which-endpoints-a-provider-may-use) for the rules per provider.

::: warning Changing the mode of an existing MongoDB installation
`DEPLOYMENT_MODE=onprem` also changes the default of `MONGODB_SINGLE_DATABASE` to `true`. An installation that has run in `saas` mode keeps tenant data in per-tenant databases (`tenant_<slug>`); after the switch the console would look for that data in the main database. Set `MONGODB_SINGLE_DATABASE=false` together with `DEPLOYMENT_MODE=onprem` to keep the data where it is.
:::

### Authentication

| Variable | Description | Default |
|----------|-------------|---------|
| `JWT_EXPIRES_IN` | JWT token expiry | `7d` |
| `PROVIDER_ENCRYPTION_SECRET` | Key that encrypts provider credentials at rest. Required: min 32 chars, must differ from `JWT_SECRET`. | — |
| `PROVIDER_ENCRYPTION_SECRET_PREVIOUS` | Earlier value of `PROVIDER_ENCRYPTION_SECRET`, or a comma-separated list of them, most recent first. Used only to read credentials that were saved under a secret you have since replaced; new credentials are always encrypted under the current secret. A previous secret is not held to the length rule of the current one. See [Rotating the encryption secret](#rotating-the-encryption-secret). | *(none)* |
| `AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS` | Failed sign-ins one account (by email) may have from one client address in 15 minutes; successful sign-ins do not count; counted across replicas when `RATE_LIMIT_PROVIDER=redis`. `0` turns the per-account limit off. | `20` |
| `AUTH_PASSWORD_CHANGE_ENDS_SESSIONS` | Changing or resetting a password ends the sessions issued before it (`401`, `session_expired`). `false` keeps them valid until they expire; a startup warning is logged. | `true` |
| `AUTH_LOGIN_TENANT_SCAN` | Legacy: a sign-in without a slug also searches every tenant database the user directory does not list for the address (and registers the account in the directory when found). A startup note is logged while it is on. Defaults to `true` for this release; it will default to `false` in a later release. | `true` |

Production refuses to start unless `PROVIDER_ENCRYPTION_SECRET` is valid, and in production credentials are never encrypted with `JWT_SECRET`. Outside production, an unset `PROVIDER_ENCRYPTION_SECRET` is reported as a configuration error and new credentials are encrypted with `JWT_SECRET` instead. Decryption also tries `JWT_SECRET`, so credentials that an earlier version saved under it stay readable and are encrypted under `PROVIDER_ENCRYPTION_SECRET` the next time they are saved. MCP connector secrets are hashed with a key derived from `PROVIDER_ENCRYPTION_SECRET`, so changing it invalidates them; set them again on each server.

#### Rotating the encryption secret

Changing `PROVIDER_ENCRYPTION_SECRET` on its own makes every credential saved under the old value unreadable. To rotate it without that:

1. Put the new value in `PROVIDER_ENCRYPTION_SECRET` and the old value in `PROVIDER_ENCRYPTION_SECRET_PREVIOUS` (several earlier values are separated by commas, the most recent first), then restart the gateway.
2. Stored credentials stay readable. Each one is encrypted under the new secret the next time it is saved, so opening and saving a provider, connector or other settings screen moves its credentials over.
3. Remove the old value from `PROVIDER_ENCRYPTION_SECRET_PREVIOUS` once everything that matters has been saved again. A credential still under a removed secret cannot be read and has to be entered again.

The list does not apply to MCP connector secrets: they are hashed, not encrypted, and still have to be set again on each server after a rotation. Decryption tries the current secret, then the previous ones in the order given, then `JWT_SECRET`; in production the gateway logs one warning per process when it reads a credential that only `JWT_SECRET` opens, which means it should be saved again (a value that is listed as a previous secret is not reported). Previous secrets are never logged or shown in the diagnostics report (only whether any are set). The list is for reading only: nothing is re-encrypted by the gateway itself and the stored format is unchanged.

In a cluster every node must run with the same `PROVIDER_ENCRYPTION_SECRET` and the same `PROVIDER_ENCRYPTION_SECRET_PREVIOUS`, and the same version: besides stored credentials, the secret seals the MCP calls that one node hands to another (see [Cluster](/guide/cluster#queue-layer)). Change the value on every node before you remove an old one from the list.

### OAuth apps offered by the deployment

An operator can register one OAuth client per provider for the whole deployment. Every workspace then sees it under **Settings → OAuth apps** as the deployment's app: MCP servers and connectors can sign in with it without a workspace registering its own. A workspace administrator can turn it off or limit it to some projects, scopes or uses; the client itself cannot be changed there. The secret is read from the environment when it is needed and is never stored. These apps are used for sign-ins only, never for the client-credentials grant.

| Variable | Description | Default |
|----------|-------------|---------|
| `OAUTH_APP_<PROVIDER>_CLIENT_ID` | Client id of the deployment's app at the provider. `<PROVIDER>` is `GOOGLE`, `MICROSOFT`, `ATLASSIAN`, `GITHUB`, `SALESFORCE`, `NOTION`, `ASANA`, `MONDAY`, `CALENDLY` or `BITBUCKET`. Offered only when the secret is set too. | — |
| `OAUTH_APP_<PROVIDER>_CLIENT_SECRET` | Its client secret. | — |
| `OAUTH_APP_MICROSOFT_DIRECTORY` | The Microsoft Entra directory the Microsoft app signs in to: its id or domain, or `organizations` for a multi-tenant app. | `organizations` |

Register `<APP_URL>/api/oauth/callback` as the redirect URI of each client. Changing a client id ends the connections made with the previous one: people sign in again. Removing the variables stops new sign-ins and renewals with that app; its record stays in each workspace, marked unavailable, until the variables come back.

### Native apps in the portal

| Variable | Description | Default |
|----------|-------------|---------|
| `NATIVE_APPS_ENABLED` | Shows the "Apps" menu in a portal: download links, the address to type into an app, and the app sessions the person is signed in with. Only shows or hides it in the portal; signing in from the native apps is not affected. | `true` |
| `NATIVE_APPS_MAC_DOWNLOAD_URL` | Download link of the Mac app. Only `http` and `https` addresses are used. Set it empty to hide the Mac card (for example on a network without internet access). | the official public download |
| `NATIVE_APPS_IOS_DOWNLOAD_URL` | Link of the iPhone and iPad app (TestFlight or App Store). Only `http` and `https` addresses are used. Empty hides the card. | empty |

Each app is a licence module of its own: `mac-app` for the Mac app and `ios-app` for the iPhone and iPad app. A workspace has an app only when its licence names the module; neither is included unless named. Without it, the app signs nobody in, and an app that is already signed in stops working (it shows that the app is not available for the workspace; its sign-in is kept and works again once the licence includes the app). The portal offers only the download cards of the apps the licence includes, and shows no "Apps" menu when it includes neither. `CONSOLE_DISABLED_SERVICES` can switch either app off for the whole deployment.

### Network & Authorization

| Variable | Description | Default |
|----------|-------------|---------|
| `TRUSTED_PROXIES` | Comma-separated IPs / CIDRs of the reverse proxies or load balancers allowed to set `X-Forwarded-For`. Token IP allowlists, the IP condition of access policies and the sign-in (including single sign-on and native app), registration, password reset and session rate limits use the address resolved through them; unset, they use the direct connection address and ignore forwarded headers, so **behind a reverse proxy or load balancer every client shares the proxy's sign-in limits until this is set**. On a hosted deployment (`DEPLOYMENT_MODE=saas`) it also switches on the default `CLIENT_API_IP_RATE_LIMIT_PER_MINUTE`. Other rate limits and audit logs take the address from `X-Forwarded-For` as received when it is unset (in production a startup warning says so). | — |
| `IAM_VALIDATE_REQUESTS` | Set to `1` to validate every authorization request against the engine's schema (diagnostics; adds about 0.1 ms per decision). | off |
| `AUTHZ_STRICT_REGISTRATION` | Set to `1` to make the API refuse to start when an `/api` route declares no authorization (neither `config.authz` nor a service path prefix). Always on under `NODE_ENV=test`. Without it, such a route is logged once at startup and every request to it is refused with `403 route_not_declared`. Intended for developers and CI. | off |
| `AUTHZ_SHARED_RESOURCE_ON_OUTAGE` | What an agent run does with a shared resource (an MCP server's tools, a skill) that nobody has restricted when the access engine cannot answer (for example while the database is unreachable): `open` keeps it in the run, `closed` leaves it out. A resource with an access list is left out in both cases. Any other value stops the gateway from starting (read as `closed` by code that skips that check). | `open` |

There is no switch for the authorization engine itself: it decides every request. See [Authorization](/guide/authorization).

An agent run is put together from the resources of its project that the person it runs for may use. When the engine cannot decide, `open` (the default, and the behaviour of earlier versions) keeps what everyone could use, so a short outage does not strip tools from running agents; the gateway logs a warning that names the setting's value. `closed` trades that availability for a stricter rule: during an outage the run has none of those shared resources until the engine answers again. Choose `closed` where a tool must never be offered on a guess.

### Registration

| Variable | Description | Default |
|----------|-------------|---------|
| `REGISTRATION_MODE` | `open` (anyone can sign up), `beta` (signup requires a beta access code), or `disabled` (public signup off) | `open` |
| `BOOTSTRAP_ORG_NAME` | On-prem bootstrap: organization name to create on first boot when no organization exists | — |
| `BOOTSTRAP_ADMIN_EMAIL` | On-prem bootstrap: owner user email | — |
| `BOOTSTRAP_ADMIN_PASSWORD` | On-prem bootstrap: owner user password (must satisfy the password policy) | — |
| `BOOTSTRAP_ADMIN_NAME` | On-prem bootstrap: owner display name | `Administrator` |

With `REGISTRATION_MODE=beta`, seed single-use access codes into the main
database with `npm run seed:beta-codes -- --count 10` (or pass explicit codes;
`--list` shows all codes and their status). The signup form then requires a
valid unused code, and each code is consumed on successful registration.

For on-prem deployments, set `REGISTRATION_MODE=disabled` together with the
three `BOOTSTRAP_*` variables: the server creates exactly one organization
owned by the given user on first boot and public signup stays off.

### Gateway (Resilience)

| Variable | Description | Default |
|----------|-------------|---------|
| `GATEWAY_REQUEST_TIMEOUT_MS` | Request timeout for provider calls | `120000` |
| `GATEWAY_RETRY_ENABLED` | Enable automatic retries | `true` |
| `GATEWAY_RETRY_MAX_ATTEMPTS` | Maximum retry attempts | `3` |
| `GATEWAY_RETRY_INITIAL_DELAY_MS` | Initial retry delay (exponential) | `200` |
| `GATEWAY_CIRCUIT_BREAKER_ENABLED` | Enable circuit breaker | `true` |
| `GATEWAY_CIRCUIT_BREAKER_THRESHOLD` | Failures before opening circuit | `5` |
| `GATEWAY_CIRCUIT_BREAKER_RESET_MS` | Time before half-open test | `30000` |

### Cache

| Variable | Description | Default |
|----------|-------------|---------|
| `CACHE_PROVIDER` | Cache backend: `none`, `memory`, `redis`. With `none`, values are not cached; counters and locks stay process-local. | `memory` |
| `GUARDRAIL_DEFAULT_FAIL_MODE` | Fail mode for new guardrails created without one: `auto` (`closed` for presets running PII or prompt-shield checks, `open` otherwise) or `open` (every new guardrail). | `auto` |
| `CACHE_TTL_SECONDS` | Default cache TTL | `300` |
| `REDIS_URL` | Redis connection URL (required when provider=redis) | — |
| `REDIS_KEY_PREFIX` | Key prefix for Redis cache | `console:` |

### Rate Limiting

| Variable | Description | Default |
|----------|-------------|---------|
| `RATE_LIMIT_PROVIDER` | Provider: `mongodb`, `memory`, `redis`. `memory` and `redis` require the same `CACHE_PROVIDER`. With `redis` the per-address sign-in, registration, password reset and session limits and the per-account password-reset limit hold across replicas; otherwise each replica counts on its own, so the effective limit is the stated one times the number of replicas. | `mongodb` |
| `RATE_LIMIT_SYNC_INTERVAL_MS` | Sync interval for distributed counters | `5000` |
| `RATE_LIMIT_MAX_TRACKED_KEYS` | Counters the in-process limiter (login and other auth endpoints, public MCP endpoints) keeps at once. When it is full, counters whose window has ended are dropped, then the ones counted least recently. A whole number from `1`; any other value (`0`, a negative or non-numeric one, `1e5`, `100,000`) uses the default. | `100000` |
| `CLIENT_API_IP_RATE_LIMIT_PER_MINUTE` | Requests one client address may make to `/api/client/*` and `/api/public/*` per minute, counted before authentication; over it the API answers `429` with `Retry-After`. IPv6 is counted per `/64`. The address follows `TRUSTED_PROXIES`, so set that first behind a proxy: without it the address is the proxy's own and every caller would share one counter. Tenants limit addresses with their own IP limits (Settings → Limits). `0` turns it off. | `600` on a hosted deployment (`DEPLOYMENT_MODE=saas`) with `TRUSTED_PROXIES` set; `0` otherwise (self-hosted, or no trusted proxy) |

Sign-in (including single sign-on and native app sign-in), registration, password reset and session issuance are limited per client
address. With `TRUSTED_PROXIES` set, that is the address resolved through the listed
proxies; without it, it is the direct connection address and forwarded headers are
ignored. Behind a reverse proxy or load balancer, set `TRUSTED_PROXIES` before
upgrading: until it is set, every client shares the proxy's address, so for example
10 sign-in attempts in 15 minutes from all users together, successful or not, block
sign-in for everyone behind that proxy. A forwarded value that is
not an IP address, such as an empty or unusually long one, is limited together
with every other such value instead of getting a counter of its own. A trailing
port (`203.0.113.9:51234`, `[2001:db8::1]:443`) is ignored.

### Egress proxy

On a network that reaches the internet only through a corporate (forward) proxy, set the standard proxy
variables on every Console process:

| Variable | Description | Default |
|----------|-------------|---------|
| `HTTPS_PROXY` | Proxy for every outbound request: `http://host:port`, or `http://user:password@host:port` with special characters in the password percent-encoded. The managed browser and the crawler use it for `http://` and `https://` sites alike. | *(unset: direct)* |
| `HTTP_PROXY` | Used when `HTTPS_PROXY` is not set. | *(unset)* |
| `NO_PROXY` | Comma-separated hosts reached directly, without the proxy: `localhost`, `127.0.0.1`, the cluster's services, internal hosts. | *(unset)* |

The managed browser and the crawler's Playwright engine launch Chromium with the proxy and with `NO_PROXY` as
its bypass list. `fetch()` (model providers, webhooks and the other plain HTTP calls) goes through undici's
environment proxy agent, installed at startup. The crawler's axios engine and local MCP servers (stdio) read
the variables themselves, as configured: a `user:password@` in a proxy URL reaches them too, see
[Stdio (subprocess) servers](#stdio-subprocess-servers). Sandboxes (Enterprise) get them only with
`SANDBOX_INHERIT_PROXY_ENV=true`, see [Sandbox](/guide/sandbox#configuration).

- **Spelling.** Use `HTTPS_PROXY` or `https_proxy` (likewise for the other two). A variable spelled any other
  way, such as `HTTPS_Proxy`, is adopted at startup with a warning in the log, but tools outside Console do
  not read it.
- **`http://` for most proxies.** The scheme says how Console talks to the proxy, not to the sites behind it:
  HTTPS sites are tunnelled through an `http://` proxy with `CONNECT`. Use `https://` only for a proxy that
  itself speaks TLS; otherwise every connection to it fails.
- **`NO_PROXY` is read differently by different clients.** For the browser and the crawler a plain entry
  (`corp.example`) covers the domain and its subdomains, `.corp.example` its subdomains only, and CIDR
  ranges (`10.0.0.0/8`) match addresses. Node's `fetch()` reads a plain entry as that exact host and ignores
  CIDR ranges, so write internal domains in the leading-dot form (`.svc.cluster.local`).
- **TLS inspection.** A proxy that re-signs certificates with a corporate CA needs `NODE_EXTRA_CA_CERTS` for
  Node and [`BROWSER_IGNORE_CERTIFICATE_ERRORS`](#browser-runtime) for the browser, which cannot read it.
- **Browser egress guard.** With `BROWSER_BLOCK_PRIVATE_NETWORK` on, a host that resolves to a private
  address stays refused. A host the server's own DNS cannot resolve is left to the proxy when the request
  goes through it: the proxy resolves the name, and in an air-gapped network it is often the only resolver
  that knows public names. A single-label name (`intranet`), a private-use domain (`.corp`, `.home`, `.lan`,
  `.intranet`) and an unresolvable host reached directly stay refused. For a request through the proxy the
  guard waits at most 3 seconds for the server's DNS. Without an egress proxy, the browser's connections
  go through a local listener of the Console process that resolves each name once, applies the rule to
  every address and connects to the address it checked.

To check the whole path, run this inside the Console container with the sites the browser cannot reach:

```bash
node --import tsx scripts/diagnose-egress-proxy.ts https://www.example.com https://other.example.com
```

It prints the proxy configuration it found, whether each URL goes through the proxy, what the server's DNS
answers, what the proxy answers when asked for the host (`403`: its policy does not allow the host; `407`:
it wants credentials), and the outcome of a real browser navigation with every request that failed. When a
navigation times out, the error names the hosts the page was still waiting on: behind an allow-listing proxy
those are usually third-party hosts (CDNs, fonts, analytics) the firewall does not let through.

### Browser Runtime

| Variable | Description | Default |
|----------|-------------|---------|
| `BROWSER_BLOCK_PRIVATE_NETWORK` | Blocks localhost, link-local, private, and reserved network egress from managed browser sessions. | `true` |
| `BROWSER_IGNORE_CERTIFICATE_ERRORS` | Ignores certificate errors in the managed browser and the crawler's Playwright engine, for a TLS-inspecting proxy whose CA Chromium cannot trust. Turns certificate checks off for every page. | `false` |
| `BROWSER_CHROMIUM_EXTRA_ARGS` | Extra Chromium flags, comma-separated, appended to every launch (for example `--proxy-bypass-list=*.corp.example;localhost`, rules separated by `;`). `--host-resolver-rules` has no effect on browser sessions while `BROWSER_BLOCK_PRIVATE_NETWORK` is on and no egress proxy is used: the Console resolves the names then. | *(empty)* |

### Outbound HTTP (SSRF Guard)

Services that fetch tenant-supplied URLs (tools, MCP servers, custom reranker
endpoints, connected external agents, inference-monitoring pollers) route
through a shared guard that blocks requests resolving to loopback, private,
link-local, CGNAT, or cloud-metadata address space, and re-validates every
redirect hop.

| Variable | Description | Default |
|----------|-------------|---------|
| `OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK` | Block outbound requests to private/loopback address space from tenant-configured integrations. | `true` |
| `OUTBOUND_HTTP_ALLOWED_HOSTS` | Comma-separated hostnames exempt from the block. Use a leading dot to match subdomains (e.g. `.svc.cluster.local`). | *(empty)* |
| `CRAWLER_ALLOW_PRIVATE_NETWORK_OPT_IN` | Whether a crawler's `allowPrivateNetwork` setting takes effect. When off, the setting is ignored and crawler fetches and webhooks follow the private-network block. Setting it on for a SaaS deployment logs a startup warning. | `true` for `onprem`, `false` for `saas` |
| `CRAWLER_RESOLVED_PRIVATE_POLICY` | What crawler fetches and webhooks do with a host name that resolves to a private, loopback, link-local, CGNAT or metadata address (and with internal-only names such as `.svc`, `.cluster.local`, `.internal`, `.local` or single-label names). `refuse` blocks the request; `warn` allows it and logs a warning per host at most every 10 minutes. Literal IP addresses and `localhost` are always refused. | `warn` for `onprem`, `refuse` for `saas` |
| `OUTBOUND_HTTP_DEFAULT_TIMEOUT_MS` | Default timeout for guarded outbound requests. | `30000` |
| `PROVIDER_PRIVATE_NETWORKS` | Private ranges that provider endpoints may reach, per organization. Entries are separated by `;`; each is `<tenantId>=<cidr>[,<cidr>...]`, and `*` in place of a tenant ID opens the ranges for every organization. IPv4 and IPv6 CIDRs are accepted (a bare address means one host); host names are not. Whitespace is ignored and two entries for one organization merge. An entry or range that cannot be read opens nothing and is logged as an error at startup. Example: `"64f0c0ffee1234567890abcd=10.50.0.0/16,fd12:3456::/48;*=100.64.10.0/24"`. See [Provider private networks](#provider-private-networks). | *(empty: nothing is opened)* |
| `PROVIDER_PRIVATE_NETWORKS_DENY` | Comma-separated CIDRs that stay refused even inside an opened range. Set it to the cluster's pod and service ranges and to any other internal range. An entry that cannot be read closes every opened network until it is fixed. | *(empty)* |
| `PROVIDER_RUNTIME_GUARD` | `enforce` or `warn`. What happens when a provider call made at request time (model, embedding, image, speech, moderation, OCR and web search) targets an address the rules above refuse. `warn` keeps the path the call took before this setting existed (plain `fetch`, or the outbound guard where the call was already made through it, as the SearxNG search is) and logs a warning beside it (once per host every 10 minutes, with the organization and the reason); `enforce` sends the call through the guard, refuses such a target and does not follow redirects. Endpoints are checked when a provider is saved in both modes. The default becomes `enforce` in a later release: set `warn` explicitly to keep the current behavior, or `enforce` to switch now. | `warn` |

Self-hosted deployments that legitimately call in-network services (e.g. a
vLLM server on a private IP) should list those hosts in
`OUTBOUND_HTTP_ALLOWED_HOSTS` rather than disabling the guard globally.

Endpoints that a person types into a provider (model, embedding, image,
speech, moderation, decision, file and vector providers) follow the
[deployment mode](#deployment-mode) instead of that global default. In `saas`
mode the block is always on and the allow-list does not apply; networks opened
with [`PROVIDER_PRIVATE_NETWORKS`](#provider-private-networks) are the
exception. In `onprem` mode private addresses are allowed unless
`OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK` is set to `true` explicitly; only then do
`OUTBOUND_HTTP_ALLOWED_HOSTS` entries matter for providers. For file and vector
providers the check runs when the provider is saved or tested and each time its
client is built, and the client's connections are checked when they are opened.
See [Files](/guide/files#which-endpoints-a-provider-may-use).

#### Provider private networks

Provider endpoints (model, embedding, image, speech, moderation, decision, file
and vector providers) are checked by a guard of their own. On SaaS it always refuses
private, loopback and link-local addresses; on a self-hosted installation it does
so only when `OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK` is explicitly `true`. A
customer's own store or model server often sits on a private address of the
customer's network, which the operator has connected to the deployment with a VPN
or a peering. `PROVIDER_PRIVATE_NETWORKS` opens those networks for chosen
organizations, and `PROVIDER_PRIVATE_NETWORKS_DENY` keeps ranges closed inside
them:

```bash
PROVIDER_PRIVATE_NETWORKS="64f0c0ffee1234567890abcd=10.50.0.0/16,fd12:3456::/48;*=100.64.10.0/24"
PROVIDER_PRIVATE_NETWORKS_DENY="10.244.0.0/16,10.96.0.0/12"
```

- A private address is allowed for an organization only when it lies inside one of
  its ranges (or a `*` range) and is not one of the addresses that are never
  opened. A name is resolved and every address it answers with has to pass.
  Public addresses are decided as before. For a file or vector provider the rule
  applies again each time its client is built and a connection is opened.
- An entry or a range that cannot be read opens nothing and is logged as an error
  at startup; the readable ranges of the same entry still apply. A deny list with
  an entry that cannot be read opens nothing for anyone until it is fixed, because
  what it was meant to keep out is unknown.
- Both settings are read once, when Console starts, on every Console process (a
  `worker` node included, see [Cluster](/guide/cluster)): restart every replica
  after changing them. The startup log has one line with the counts
  (organizations with ranges of their own, opened ranges, ranges opened for every
  organization, deny ranges), an error line that lists the entries that cannot be
  read, and a warning for an opened range that overlaps an address that is never
  opened.
- They apply wherever the provider guard blocks private targets: always on SaaS
  and, on a self-hosted installation, only with
  `OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK=true` (hosts in
  `OUTBOUND_HTTP_ALLOWED_HOSTS` keep passing there). Webhooks, tools, MCP servers,
  alert channels, browser sessions, the crawler, OCR webhooks and imports are not
  covered: they follow the `OUTBOUND_HTTP_*` settings above.
- Never opened, whatever the entries say: loopback, link-local (which holds the
  cloud metadata services), multicast and reserved addresses, the IPv6 forms that
  carry an IPv4 address, Console's own addresses and the ranges in
  `PROVIDER_PRIVATE_NETWORKS_DENY`. The names `localhost` and `*.localhost` stay
  refused as well.

[Private networks on SaaS](/guide/providers#private-networks-on-saas) describes the
procedure, the complete list of addresses that are never opened, how to find a
tenant ID, and how `mongodb+srv://` connection strings are checked.

### MCP Gateway

Limits on the MCP gateway: what a failed tool call and a server's request log
keep, what a server's tool list may bring in, the default call rate, the pool of
stdio subprocesses and the controls on their packages, the SSE transport, and the
public (unauthenticated) endpoints. Secret values the server holds (its upstream
credential, stdio environment values, runtime headers) are masked as
`[REDACTED]` in the error text before it is cut to length or stored.

| Variable | Description | Default |
|----------|-------------|---------|
| `MCP_ERROR_MESSAGE_MAX_CHARS` | Longest error message a failed tool call hands back to its caller (minimum `256`). | `8192` |
| `MCP_LAST_ERROR_MAX_CHARS` | Longest `lastError` message stored on an MCP server record (minimum `64`). | `2048` |
| `MCP_LAST_ERROR_THROTTLE_MS` | An identical `lastError` is not written again within this window. `0` writes every time. | `60000` |
| `MCP_LOG_TOOL_NAME_MAX_CHARS` | Longest tool name stored in an MCP request-log row (minimum `16`). | `200` |
| `MCP_LOG_USER_AGENT_MAX_CHARS` | Longest caller user-agent stored with an MCP request-log row (minimum `16`). | `300` |
| `MCP_LOG_CLIENT_META` | Store the `params._meta` an MCP host sends with a tool call in the request-log row (under `_client.meta`, bounded and with sensitive values masked; coordinates are never stored). `false` stores nothing. | `true` |
| `MCP_LOG_CLIENT_META_MAX_BYTES` | Largest serialized `_meta` kept per request-log row; keys beyond it are dropped and the row is marked `_truncated` (minimum `256`). | `2048` |
| `MCP_ALLOWED_ORIGINS` | Comma-separated browser origins allowed to call the MCP endpoints besides the app's own (`APP_URL`): exact origins or `*.example.com` wildcards. A request whose `Origin` header is not allowed gets `403`; a request without one (server-side MCP clients) is not affected. | *(none)* |
| `MCP_SERVER_INFO_NAME` | `serverInfo.name` the gateway answers `initialize` with. | `cognipeer-mcp-gateway` |
| `MCP_OAUTH_DEFAULT_CONNECTION_MODE` | Connection mode of an OAuth 2.0 server that has none set, and the form's default: `tenant` (one shared connection an administrator connects) or `user` (each person connects their own account). | `tenant` |
| `MCP_OAUTH_TENANT_FALLBACK` | Allow the mode "the person's own connection, else the shared one" (`user_then_tenant`). Off, that mode cannot be saved and a server that has it acts as `user`. | `false` |
| `MCP_OAUTH_UNATTENDED_RUNS` | A per-user OAuth server in a run with no one present (trigger, schedule, flow): `deny` refuses the call and the model is told why; `accountable_user` uses the connection of the person the run is accountable to. | `deny` |
| `MCP_OAUTH_PERSON_CHANNELS` | A per-user OAuth server called for a verified person where no sign-in can be asked for (messaging channel, API, MCP client, voice): `own` uses that person's own connection when they have one; `deny` always refuses. | `own` |
| `MCP_OAUTH_NOTIFY_REFUSED` | E-mail the person whose own connection a refused call needed (at most once a day per server and node). Needs SMTP. | `true` |
| `MCP_OAUTH_AUTHORIZE_TIMEOUT_SECONDS` | How long a paused agent turn waits for the person to connect their account before the tool reports that it was not authorized (minimum `60`). | `900` |
| `MCP_UPSTREAM_MAX_RESPONSE_BYTES` | Largest response body read from the upstream of an OpenAPI or remote MCP server; a bigger one fails the call (minimum `65536`). | `8388608` |
| `MCP_UPSTREAM_TIMEOUT_MS` | Longest a call to that upstream may take, headers and body together (minimum `1000`). | `90000` |
| `MCP_MAX_TOOLS_PER_SERVER` | Most tools kept from one server's tool list when its tools are discovered; the first ones the server lists are kept, the rest are dropped and one warning with the counts is logged. A blank, zero, negative or non-numeric value takes the default; to allow more, raise it. | `500` |
| `MCP_MAX_DISCOVERY_BYTES` | Most bytes a server's whole tool list may have as it is kept, measured after the per-tool limits below; the tool that no longer fits and every tool after it are dropped (minimum `65536`; a blank, zero, negative or non-numeric value takes the default). | `8388608` |
| `MCP_MAX_TOOL_SCHEMA_BYTES` | Most bytes one tool's input schema may have. A tool above it is kept without its parameters (the schema is not stored), its definition is flagged high and it waits for review (minimum `1024`; a blank, zero, negative or non-numeric value takes the default). | `65536` |
| `MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE` | Tool calls per minute for each caller and server, for a server that has no rate-limit rules of its own (its own rules replace this). `0` turns the default off; a value above `1000000` is read as `1000000`; a blank, negative or non-numeric value takes the default. | `1200` |
| `MCP_INVOKE_CONCURRENCY` | Concurrent MCP tool invocations per node when calls are routed through the job queue. | `4` |
| `MCP_STDIO_ENABLED` | Allow stdio (npx/uvx) MCP servers to run as subprocesses of the gateway: processes of the gateway's host, under the gateway's user, without file or network isolation. Read [Stdio (subprocess) servers](#stdio-subprocess-servers) before leaving it on. Sandbox execution is unaffected. `false`, `0`, `no` or `off` turn it off, any other value turns it on. A `saas` deployment that turns it on logs a one-time warning, an `onprem` deployment a one-time notice. Packages install without npm install scripts and without uv source builds, and a server names an exact package version. | `true` on `onprem`, `false` on `saas` |
| `MCP_STDIO_MAX_CONCURRENT` | Stdio (npx/uvx) MCP subprocesses running at once, all tenants together. | `8` |
| `MCP_STDIO_MAX_CONCURRENT_PER_TENANT` | One tenant's share of them; a call over it is refused with an error saying so. `0` leaves only the process-wide limit, which suits an installation with a single tenant. | half of `MCP_STDIO_MAX_CONCURRENT`, at least `1` |
| `MCP_STDIO_TIMEOUT_MS` | Longest one stdio run may take, from start to answer, before the process is stopped (minimum `1000`; a blank, zero, negative or non-numeric value takes the default). Read once at process start. | `90000` |
| `MCP_STDIO_MAX_OUTPUT_BYTES` | Most a stdio process may write to its standard output in one run; a run that writes more is stopped and fails (minimum `65536`; a blank, zero, negative or non-numeric value takes the default). Read once at process start. | `8388608` |
| `MCP_STDIO_PACKAGE_ALLOWLIST` | Comma-separated packages a stdio server may name: an exact package name, `@scope/*` or a `prefix*` pattern. Checked when a server is saved and each time it runs, for subprocess and sandbox servers alike. Names are compared without regard to case (and, for Python packages, with `-`, `_` and `.` read as one character). An entry with a version in it, or with a `*` anywhere but at the end, matches nothing; a bare `*` allows everything. Empty allows any package. Entries are used as written (spaces around them and repeats are dropped), and none is discarded for its shape: a mistyped entry matches nothing, so the list stays restrictive. The list names the package a server runs, not its dependencies: see [Packages](#stdio-subprocess-servers). | *(none)* |
| `MCP_STDIO_NPM_REGISTRY` | npm registry every stdio process uses. When set, it is forced on every process and replaces the registry the gateway's or a server's own environment names (`NPM_CONFIG_REGISTRY`). It applies to subprocess servers and, when a bridge starts, to sandbox servers (a running bridge keeps the package it has installed until it is restarted). Must be an `http` or `https` address: anything else is ignored, reported as a configuration error, and a production start-up refuses it. The address may carry credentials (`https://user:token@host/`); the process can read its own environment, so prefer a mirror that does not need a per-request secret from it. | *(none)* |
| `MCP_STDIO_PYTHON_INDEX_URL` | The same for the Python package index: forced on every process, replacing `UV_INDEX_URL`, `UV_EXTRA_INDEX_URL` and the `PIP_*INDEX*` settings of the gateway's or a server's environment. Same address rules and the same note on credentials. | *(none)* |
| `MCP_STDIO_ENFORCE_PIN_AT_RUN` | A stdio server whose package is not an exact version fails when it runs, with a message that names the edit that fixes it, not only when it is saved. `false`, `0`, `no` or `off` turn it off for a transition, any other value (blank included) leaves it on. | `true` |
| `MCP_STDIO_ISOLATE_HOME` | Each workspace's stdio processes get their own home directory and package cache under the data directory (`DATA_DIR`, in `mcp-stdio/<workspace>/`). `false`, `0`, `no` or `off` turn it off and the processes use the gateway user's home and caches as before; any other value (blank included) leaves it on. See [Home and package cache](#stdio-subprocess-servers). | `true` |

#### Tool lists and the default call rate

A server's tool list comes from a third party, so what it may bring in is bounded when the tools are discovered: when a server is created, refreshed or has its source edited, and for the MCP tools of the Tools service (remote and stdio sources; the tools Console builds itself from an OpenAPI document or an internal service are not capped, because a legitimate document can list many operations). At most `MCP_MAX_TOOLS_PER_SERVER` tools are kept, the first ones the server lists, and the tools as kept may not exceed `MCP_MAX_DISCOVERY_BYTES` (measured after the per-tool limits below). When a limit cuts a list, one warning with the counts is logged (no tool names and no address) and the audit row of the refresh shows the new tool count.

Each tool is held to limits of its own. A description or title is cut at 20,000 characters, which is also what the definition scan reads, so the text the model sees is the text that was scanned. A tool whose input schema is larger than `MCP_MAX_TOOL_SCHEMA_BYTES`, or nested beyond 64 levels, is kept without its parameters (its schema is not stored, and the tool lists an empty one that records the original size), is flagged high and waits for review, and the reviewer sees why. A definition that is larger than the scan reads (more than 400 text values in its schema, nested deeper than 12 levels, or text beyond 20,000 characters) is flagged high as well. The three limits take their default for a blank, zero, negative or non-numeric value, so a slip cannot remove them; raise one if a server legitimately lists more.

Upgrading can send a pinned definition back to review: a definition stored earlier whose description was above 20,000 characters, whose schema was above the limit or nested beyond 64 levels, or whose annotations were that deep, no longer matches what is stored once it is cut, so on the server's next refresh it shows as changed and waits for approval. A definition that is only flagged now, and has not changed, keeps its approval. A server that lists more than `MCP_MAX_TOOLS_PER_SERVER` tools loses the ones beyond the limit on its next refresh.

A server that has no rate-limit rules of its own is limited to `MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE` calls per minute for each caller and server (1200 is 20 calls per second). The caller is, in this order of preference, the person, the API token, the client address or the agent; calls that carry none of them share one bucket per server. Rules set on the server, on the server or on any of its tools, replace the default completely, and a composite server is counted at its members. `0` turns the default off. A caller that makes more than the limit to one server is refused with `Rate limit reached for this server (1200 calls per minute per caller). Try again in N seconds.` (`429` with `Retry-After` on the REST routes, a failed tool result on the MCP protocol routes) until its minute ends or a rule or this setting changes, so raise it, or give that server rules, where a busy integration needs more. Without `RATE_LIMIT_PROVIDER=redis` (and `CACHE_PROVIDER=redis`), each replica counts its own calls, so a caller can reach the limit on every replica; a count shared by the whole cluster needs Redis, and costs one counter operation on it for every call to a server without rules of its own.

#### Stdio (subprocess) servers

A stdio MCP server is an npm (`npx`) or Python (`uvx`) package that the gateway starts for each tool call
or discovery run, talks to over its standard input and output, and stops again. A server has an execution
mode: **Subprocess** (the default) runs the package on the gateway's own host; **Sandbox** (Enterprise,
with the Sandbox module) runs it in a sandbox container, and `MCP_STDIO_ENABLED` does not apply to it.
A subprocess server is also started once when it is saved, to discover its tools.

::: warning Subprocess servers are not isolated
A subprocess is a process of the gateway's host under the same operating system user as the gateway. It has
that user's access to files and to the network (the loopback interface and the internal network included),
and it runs code fetched from a package registry. Console limits how it is started and what it inherits
(below), but it does not confine it.
:::

**The default.** `MCP_STDIO_ENABLED` is on for `onprem` (the default with SQLite) and off for `saas`. The
self-hosted default stays on, and the gateway writes one notice to the log, once per process, that says what
that means. The people who can create such a server hold admin-level MCP permission in their workspace (see
below); on an installation with one workspace those are your own administrators. Leave it on when you trust
them with the host. Turn it off with `MCP_STDIO_ENABLED=false` when the installation hosts several workspaces
for parties that do not trust one another, when the gateway's user can reach things a package must never see,
or when you do not use stdio servers. Sandbox execution is the alternative that keeps the package off the host. With the runner off, a
new subprocess server cannot be saved; servers that already exist stay saved, and their calls and discovery
fail with a message that says stdio execution is disabled.

**Who may create one.** Creating or changing a server that runs as a subprocess needs admin-level permission
on the MCP service (the owner or admin role, or an explicit admin-level grant). Write level is not enough:
such a server runs a package of the person's choosing, with arguments and environment values of their
choosing, on the host.

**What the process inherits.** The gateway's own environment is never passed on as a whole. The process gets:

| Passed on | Variables |
|-----------|-----------|
| Platform plumbing | `PATH`, `HOME` (a directory of the workspace while `MCP_STDIO_ISOLATE_HOME` is on), `USERPROFILE`, `TMPDIR`, `TEMP`, `TMP`, `LANG`, `LC_ALL`, `LC_CTYPE`, `SHELL`, `NODE_ENV` and the Windows system variables npx and uv need (`SystemRoot`, `windir`, `ProgramFiles`, `ProgramFiles(x86)`, `ProgramData`, `APPDATA`, `LOCALAPPDATA`, `COMSPEC`, `PATHEXT`) |
| Egress | `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, in upper or lower case |
| Package sources | `PIP_INDEX_URL`, `PIP_EXTRA_INDEX_URL`, `PIP_TRUSTED_HOST`, and every variable whose name starts with `NPM_CONFIG_` or `UV_`; the index and registry ones are replaced by `MCP_STDIO_NPM_REGISTRY` and `MCP_STDIO_PYTHON_INDEX_URL` when those are set |
| The server's own settings | The environment values entered on the server (stored encrypted), applied on top of the rest, so they can replace any of the names above; only the home and cache settings (while `MCP_STDIO_ISOLATE_HOME` is on), the registry and index locks and the install guards below stay out of their reach |

**Home and package cache.** With `MCP_STDIO_ISOLATE_HOME` on (the default), Console sets `HOME`, `USERPROFILE` (Windows hosts), `NPM_CONFIG_CACHE` and `UV_CACHE_DIR` itself, last, to directories of the server's workspace under `DATA_DIR/mcp-stdio/<workspace>/` (`home`, `npm-cache`, `uv-cache`, created for the gateway user only), so the workspaces on a host no longer share the gateway user's `~/.npmrc`, tool configuration and package cache, and a server's own environment cannot replace them. If the directories cannot be created the run does not start; it never falls back to the shared home. The caches are not cleaned up automatically: plan disk space under `DATA_DIR`. The first start of a package in a workspace downloads it again and the cache uses more disk. A registry credential kept in the gateway user's `~/.npmrc` or `~/.config` no longer reaches the processes: set `MCP_STDIO_NPM_REGISTRY` or `MCP_STDIO_PYTHON_INDEX_URL`, or an explicit user configuration in the server's environment. Set it to `false` to go back to the gateway user's home. Sandbox execution already runs in its own container and is not affected.

Everything else stays behind, including Console's signing and encryption secrets, database and cache connection
strings, mail and provider credentials, and any cloud or model credentials set in the gateway's environment.

Some of what is passed on can hold credentials, and it is passed on as configured: a proxy URL can contain
`user:password@`, a registry or index setting can contain a token, and `HOME` is where the user's own tool
configuration lives (for example an npm user configuration with a registry token). The package cache and the
proxy and registry settings of an installation behind a corporate proxy or a private registry need them, so
they are not filtered. If the gateway's user keeps credentials in those places that a package must not see,
run the gateway under a dedicated user with its own home, authenticate the proxy by network location instead
of in the URL, or turn the runner off.

**Install guards.** Console sets `npm_config_ignore_scripts=true` (no npm install scripts) and `UV_NO_BUILD=1`
(no source builds) last, and drops every other spelling of either name (npm reads its `npm_config_*` names in
any case, with `-` or `_`), so neither the gateway's environment nor a server's own environment turns them
back on. Only the package's own entry point runs. `npm_config_yes=true` and `NO_COLOR=1` are set the same way.

**Packages.** A server names an exact version, such as `@scope/mcp-server@1.2.3` or
`mcp-server-fetch==2025.4.7`; a range, a tag such as `latest` or no version is refused when the package is
saved, and, with `MCP_STDIO_ENFORCE_PIN_AT_RUN` on (the default), when the server runs: a server saved before
the rule stops with an error that names the edit that fixes it until an administrator pins its package. Turn
the setting off to keep such servers running while you edit them. `MCP_STDIO_PACKAGE_ALLOWLIST` limits which
packages a server may name, at the same two moments, and for a sandbox-mode server as well as a subprocess one.
The pin and the allow-list cover the package itself only: **the dependencies of the named package are neither
pinned nor verified**. npm and uv resolve them when the package is installed, and `npx -y` and `uvx` offer no lock
file or integrity check, so a package on the list can still pull in dependencies the list does not name. To control
what can be installed, point the processes at a registry mirror you curate
and lock it with `MCP_STDIO_NPM_REGISTRY` and `MCP_STDIO_PYTHON_INDEX_URL`: they are forced on every process, and
the registry and index settings of a server's environment (`NPM_CONFIG_REGISTRY`, `UV_INDEX_URL`,
`UV_EXTRA_INDEX_URL`, `PIP_*INDEX*`) are dropped. The mirror, and what it lets through, is infrastructure you operate.

**Limits.** At most `MCP_STDIO_MAX_CONCURRENT` processes run at once on a node, and one workspace may hold
`MCP_STDIO_MAX_CONCURRENT_PER_TENANT` of them. A run stops after `MCP_STDIO_TIMEOUT_MS` or when it writes more
than `MCP_STDIO_MAX_OUTPUT_BYTES`. A process runs in a process group of its own and stopping a run stops the whole
group, so what `npx` or `uvx` started goes with it. The error a caller gets for a failed tool call does not carry the
process's standard error; it is written to the gateway's log, with secret values masked, and is shown only to the
person who saves, refreshes or tests the server. Nothing limits the memory or processor time of a process or of the
processes it starts itself; use the limits of the container or service the gateway runs in. The sandbox bridge (Enterprise)
refuses a request body above 4 MiB with `413`.

#### SSE streams

The legacy SSE transport keeps one open stream per client (`GET …/sse`), fed by
`POST …/message?sessionId=…`. A session belongs to the caller that opened it:
a message naming a session that does not exist, or that another token (or the
public endpoint) opened, is answered `404`. A stream over a limit is answered
`429` or `503` with a `Retry-After` header and a JSON body. `0` turns a limit
off.

| Variable | Description | Default |
|----------|-------------|---------|
| `MCP_SSE_MAX_SESSIONS` | Open streams per process. Streams on public endpoints stop at 75% of it, so API-token callers keep room. | `2000` |
| `MCP_SSE_MAX_SESSIONS_PER_IP` | Open streams one client address may hold on the public endpoints. | `50` |
| `MCP_SSE_IDLE_TIMEOUT_MS` | A stream that has received no message for this long is closed. The keep-alive comments the gateway sends do not count. | `1800000` |
| `MCP_SSE_MAX_BUFFERED_BYTES` | A stream whose unsent output (a client that stopped reading) exceeds this is closed. | `8388608` |
| `MCP_SSE_KEEPALIVE_MS` | Interval of the comment frame that keeps a quiet stream open through proxies. | `25000` |

The `endpoint` event carries the path of the message URL
(`/api/…/message?sessionId=…`), never an absolute URL. MCP clients resolve it
against the URL they opened the stream on, so it does not depend on `APP_URL`
or on the request's `Host` and `X-Forwarded-*` headers, and a client may reach
the gateway under any hostname.

With several replicas and a Redis relay, a message for a stream on a public
endpoint may reach a different replica than the one holding the stream: the
response is relayed to that replica, provided the stream was opened on the same
endpoint by an anonymous caller. Streams opened with an API token stay on the
replica that holds them, so route their `POST …/message` calls to the same
replica (session affinity) or use the streamable HTTP transport instead.

#### Public endpoints

Servers whose access mode is `public` answer at `/api/public/mcp/…` without a
token. Those routes accept JSON bodies only (`415` otherwise), answer a request
over its rate with `429` and a `Retry-After`, and report a failed tool call
without the upstream's text: *Tool execution failed* or *Upstream request
failed (status N)*, followed by the id of the request-log row that holds the
detail. Invalid arguments and unknown tool names are reported as such
(JSON-RPC `-32602`). Calls are also logged with the caller's address and user
agent, and with smaller payloads than token calls.

| Variable | Description | Default |
|----------|-------------|---------|
| `MCP_PUBLIC_RATE_LIMIT_PER_MINUTE` | Requests per client address and endpoint per minute (and ten times that per address across all public endpoints). Also applies to the public A2A endpoints. `0` turns these limits off. | `300` |
| `MCP_PUBLIC_ENDPOINT_RATE_LIMIT_PER_MINUTE` | Requests per endpoint per minute from all callers together, whatever address they appear to come from. Unset, it is twenty times `MCP_PUBLIC_RATE_LIMIT_PER_MINUTE`. `0` turns it off. | `6000` |
| `MCP_PUBLIC_BODY_LIMIT_BYTES` | Largest request body a public POST may carry, on the public MCP and public A2A endpoints (minimum `1024`). A larger body is refused with `413`. | `1048576` |
| `MCP_PUBLIC_MAX_INFLIGHT_PER_TENANT` | Tool calls one tenant may have running at once through its public endpoints; a call over it gets `503`. `0` turns the cap off. | `100` |
| `MCP_PUBLIC_LOG_PAYLOAD_LIMIT_BYTES` | Largest request or response payload a public call stores in the request log (minimum `256`). | `16384` |
| `MCP_PUBLIC_MAX_ARGUMENT_CHARS` | Longest string a public tool call may carry in its arguments, at any depth; a longer one fails the call (minimum `256`). Arguments the tool's input schema does not declare are dropped unless the schema accepts extra keys. | `32768` |

The client address is the one Fastify resolves; when the gateway runs behind a
reverse proxy, list the proxy in `TRUSTED_PROXIES` so the address cannot be
supplied by the caller. The per-endpoint rate
(`MCP_PUBLIC_ENDPOINT_RATE_LIMIT_PER_MINUTE`) does not depend on the address. An
endpoint used by many people behind one corporate gateway may need
`MCP_PUBLIC_RATE_LIMIT_PER_MINUTE` raised, since everyone behind an address
shares that address's rate. The counters are kept under the server's stored ids
and per process; with `RATE_LIMIT_PROVIDER=redis` the per-endpoint limits are
shared by all replicas.

### Cluster & Queue

| Variable | Description | Default |
|----------|-------------|---------|
| `NODE_ROLE` | Node role: `main`, `worker`, or `all` | `all` |
| `NODE_NAME` | Unique node name (used in the cluster registry) | `<hostname>-<pid>` |
| `CLUSTER_DEFAULT_NODE_NAME` | Default node for new instance assignments | First online node |
| `QUEUE_PROVIDER` | Queue backend: `auto`, `memory`, `bullmq` | `auto` (bullmq when Redis is configured) |
| `QUEUE_REDIS_URL` | Redis URL for BullMQ | Falls back to `REDIS_URL` |
| `QUEUE_PREFIX` | BullMQ key prefix | `console:q:` |
| `QUEUE_DEFAULT_ATTEMPTS` | Default retry attempts per job | `3` |
| `QUEUE_DEFAULT_BACKOFF_MS` | Default backoff between retries | `1000` |
| `REDTEAM_SCAN_CONCURRENCY` | Red-team scans run at once per node | `2` |
| `DATASET_GEN_CONCURRENCY` | Dataset generation jobs run at once per node | `2` |
| `EVALUATION_RUN_CONCURRENCY` | Evaluation runs executed at once per node | `2` |
| `EVALUATION_RUN_STALE_MS` | A running evaluation without a heartbeat for this long (ms) is marked failed | `600000` |
| `EVALUATION_RUN_HEARTBEAT_MS` | How often a running evaluation writes its heartbeat (ms) | `30000` |
| `EVALUATION_RUN_CANCEL_POLL_MS` | How often a running evaluation looks for a cancel request (ms) | `5000` |
| `EVALUATION_TARGET_TIMEOUT_MS` | Timeout of one model or knowledge-base target call (ms) | `180000` |
| `EVALUATION_AGENT_TIMEOUT_MS` | Timeout of one agent target call (ms) | `600000` |
| `EVALUATION_JUDGE_TIMEOUT_MS` | Timeout of one judge call (ms) | `120000` |
| `ANALYSIS_RUN_CONCURRENCY` | Analysis runs executed at once per node | `2` |
| `ANALYSIS_MAX_RUN_CONVERSATIONS` | Upper bound of conversations one analysis run reads | `5000` |
| `RAG_INGEST_CONCURRENCY` | Documents indexed at once per node | `2` |
| `RAG_INGEST_BOOT_RESUME_MAX` | Interrupted ingest jobs resumed at startup | `500` |
| `RAG_REINDEX_CONCURRENCY` | Reindex jobs run at once per node | `1` |
| `VECTOR_MIGRATION_CONCURRENCY` | Vector migration jobs run at once per node | `2` |
| `CRAWLER_RUN_CONCURRENCY` | Crawl runs executed at once per node | `2` |
| `CRAWLER_RESTART_ORPHANED_RUNS` | Re-queue crawl runs whose process stopped: a crawl handed back at shutdown, or one nothing has written for 90 s (at most twice per run); `false` fails them instead | `true` |
| `BROWSER_ACTION_CONCURRENCY` | Browser actions executed at once per node | `4` |
| `BATCH_ITEM_CONCURRENCY` | Batch items processed at once per node | `4` |
| `BATCH_MAX_REQUESTS` | Maximum requests accepted in one batch | `10000` |
| `SNAPSHOT_JOB_CONCURRENCY` | Snapshot jobs run at once per node | `2` |
| `MCP_INVOKE_CONCURRENCY` | MCP tool invocations at once per node | `4` |
| `EVALUATION_INVOKER` | `gateway` routes evaluation model calls through the gateway; any other value invokes in-process | in-process |
| `TENANT_SCOPE_STRICT` | Set to `1` to make a tenant query outside a `runWithTenantScope()` scope throw instead of warn (recommended for dev/CI) | off |

The concurrency and limit values are positive integers; an unset, zero or non-numeric value uses the default.

See [Cluster](/guide/cluster) for the full topology / assignment model.

### Agent Runs

Every agent call is a run. A synchronous call waits up to `AGENT_SYNC_TIMEOUT_MS` and then answers `202` while the run keeps going; runs can also be queued (`background`), deferred (low priority) or scheduled, and an agent's triggers start runs on a cron schedule (in a timezone), once at a set time, or on Run now. See [Agent background execution](/guide/agent-background-execution).

| Variable | Description | Default |
|----------|-------------|---------|
| `AGENT_SYNC_TIMEOUT_MS` | How long a synchronous call waits for its run (minimum `5000`). After that the call answers `202` with the run and it continues in the background. Keep it below the shortest infrastructure timeout (load balancer, gateway) in the deployment | `600000` |
| `AGENT_BACKGROUND_MAX_DURATION_MS` | Longest wall-clock any run may take (an inline run after it detached, background and deferred runs), independent of the agent's own `maxWallClockMs` | `1800000` |
| `AGENT_RUN_MAX_ACTIVE_PER_TENANT` | Default-class runs queued or running per tenant, synchronous calls included. `0` = no cap. The tenant quota `maxConcurrentAgentRuns` lowers it | `250` |
| `AGENT_RUN_MAX_ACTIVE_PER_PROJECT` | The same per project. `0` = off | `0` |
| `AGENT_RUN_CONCURRENCY` | Default-class queue workers per node | `4` |
| `AGENT_DEFERRED_MAX_RUNNING_PER_TENANT` | Deferred (low priority) runs executing at once per tenant | `2` |
| `AGENT_DEFERRED_MAX_QUEUED_PER_TENANT` | Deferred runs queued or scheduled per tenant. A new run over it is refused with `429` | `10000` |
| `AGENT_DEFERRED_CONCURRENCY` | Deferred queue workers per node | half of `AGENT_RUN_CONCURRENCY`, at least `1` |
| `AGENT_DEFERRED_MAX_WAIT_MS` | A deferred or scheduled run that has not started this long after it became due fails with reason `expired` (minimum `60000`) | `86400000` |
| `AGENT_RUN_CALLBACK_CONCURRENCY` | Callback delivery workers per node | `4` |
| `AGENT_RUN_DRAIN_TIMEOUT_MS` | On shutdown: how long to wait for runs executing on this node before marking the rest `interrupted`. The drain runs before the HTTP server waits for its open connections, so a caller waiting on such a run is answered (`503 agent_run_interrupted`) and open streams end. Kept below `SHUTDOWN_TIMEOUT_MS` minus 3 seconds | `10000` |
| `AGENT_TRIGGER_TICK_MS` | How often the trigger scheduler looks for due slots (minimum `5000`) | `30000` |
| `AGENT_TRIGGER_MISFIRE_GRACE_MS` | A missed trigger slot older than this is skipped; at most one catch-up run fires | `3600000` |
| `AGENT_WEBHOOK_BODY_LIMIT_BYTES` | Largest body an incoming trigger webhook accepts (min 16384, max 26214400); larger deliveries get 413 | `5242880` |
| `AGENT_WEBHOOK_RATE_LIMIT_PER_MINUTE` | Runs one webhook trigger starts per minute (`0` = off). Per node unless `RATE_LIMIT_PROVIDER=redis` | `60` |
| `AGENT_IMPORT_MAX_DOCUMENT_BYTES` | Largest agent definition document (JSON, YAML or Markdown) that **New → Import** accepts (min 16384, max 26214400); a larger one is refused with 400. The document travels inside a JSON request, so `NEXT_BODY_SIZE_LIMIT` must leave room for it too | `2097152` (2 MB) |
| `AGENT_REMINDERS_ENABLED` | Platform switch for agent reminders. `false`: no agent is offered the reminder tools and due reminders are not run | `true` |
| `AGENT_REMINDER_MIN_DELAY_SECONDS` | Shortest reminder delay any agent may use (minimum `30`) | `60` |
| `AGENT_REMINDER_MAX_HORIZON_HOURS` | Furthest ahead any agent may set a reminder (`1`..`720`) | `168` |
| `AGENT_REMINDER_MAX_ACTIVE_PER_SESSION` | Scheduled reminders one session may hold at once | `10` |
| `AGENT_REMINDER_MAX_FIRES_PER_SESSION` | Reminders one session may ever create (stops a reminder that keeps re-arming itself). A repeating reminder counts once | `100` |
| `AGENT_REMINDER_SERIES_ENABLED` | Platform switch for repeating reminders ("every day at 09:00"). An agent offers them only when its own `reminders.recurring.enabled` is on too. `false`: no agent may set one, and a waiting series ends at its next occurrence | `true` |
| `AGENT_REMINDER_SERIES_MAX_ACTIVE_PER_USER` | Upper bound for the running series one person may have with one agent (`1`..`100`; the agent's own default is `5`) | `20` |
| `AGENT_REMINDER_SERIES_MAX_DAYS` | Upper bound for how long a series may run (`1`..`366`) | `90` |
| `AGENT_REMINDER_SERIES_MAX_OCCURRENCES` | Upper bound for the number of times a series may fire (`1`..`1000`) | `90` |
| `AGENT_REMINDER_SERIES_MAX_PER_MONTH` | Upper bound for the occurrences of one series in 30 days (`1`..`744`; the agent's own default is `62`) | `744` |
| `AGENT_CHAT_CONCURRENCY` | Concurrent agent chat turns per node | `4` |
| `AGENT_MESSAGE_STORE_BOOT_MIGRATION` | On start, move the conversations of an installation upgraded from a release that kept messages on the conversation into the message store, before the server serves. `false`: the server only warns, and `scripts/migrate-conversation-messages.ts --apply` is run by hand | `true` |
| `AGENT_RUN_RETENTION_DAYS` | How long run records (`userMessage`, result) are kept, counted from when the run finished (a scheduled or deferred run is also kept until it was due). A repeating reminder that is paused or over is kept as long, counted from its pause or end; a running one is never removed, and removing its old occurrences does not reset its monthly or failure counts | `30` |
| `AGENT_RUN_HEARTBEAT_INTERVAL_MS` | How often a worker stamps the heartbeat of a running run (minimum `1000`) | `15000` |
| `AGENT_RUN_HEARTBEAT_STALE_MS` | A running run whose heartbeat is older than this is failed as `worker_lost`, or with durable runs continued on another node (at least three heartbeat intervals) | `45000` |
| `AGENT_DURABLE_RUNS` | [Durable runs](/guide/agent-background-execution#durable-runs): a background run checkpoints its turn sparsely and continues on another node after a shutdown or a node failure | `true` |
| `AGENT_CHECKPOINT_INTERVAL_MS` | Longest time between two checkpoints of a turn that has one (minimum `1000`) | `10000` |
| `AGENT_RUN_MAX_RECOVERIES` | Times a run whose node died is continued elsewhere before it fails as `worker_lost` (`0`..`10`; shutdown handoffs do not count) | `2` |
| `AGENT_STATE_MAX_BYTES` | Cap on one stored conversation state document (the turn snapshot plus, while a run waits for an approval or an answer, the paused copy), as stored: compressed and base64 (`100000`..`15000000`). The default suits Cosmos DB for MongoDB RU (2 MB document limit); MongoDB and Cosmos vCore (16 MB) can go up to 15 MB. A state over the cap is trimmed (tool outputs first); a pause that still does not fit fails the run with the reason | `1500000` |
| `AGENT_RUN_REQUEUE_AFTER_MS` | A queued run that no worker picked up after this long is republished (minimum `10000`); the republish uses a job id of its own for each window, so a job that failed before it claimed its run is tried again | `120000` |

`AGENT_BACKGROUND_MAX_CONCURRENT_RUNS_PER_TENANT` and `AGENT_BACKGROUND_MAX_CONCURRENT_RUNS_PER_PROJECT` are replaced by `AGENT_RUN_MAX_ACTIVE_PER_TENANT` and `AGENT_RUN_MAX_ACTIVE_PER_PROJECT`; the new caps also count synchronous calls.

### Entity Health & Alerting

Health views, alert rules and reports for agents, models, knowledge bases, MCP servers and tools read 5-minute rollups that every node buffers in memory and flushes to the database. See [Monitoring](/guide/monitoring#alerts-incidents) for how alert rules use them and [Agent Tracing](/guide/tracing#session-status) for how a session's status is decided.

| Variable | Description | Default |
|----------|-------------|---------|
| `ENTITY_METRICS_FLUSH_MS` | How often buffered rollup increments are written to the database (minimum `1000`). Alert evaluation only reads data older than this, so a longer interval delays alerts by the same amount | `30000` |
| `ENTITY_METRICS_RETENTION_DAYS` | Rollup buckets older than this many days are expired (database TTL plus an hourly purge, minimum `1`). Health ranges and baselines cannot look further back than this | `45` |
| `ENTITY_METRICS_MAX_BUFFERED_ROWS` | Cap on distinct rollup rows buffered per process (minimum `100`); new rows beyond the cap are dropped and counted, existing rows keep accumulating | `50000` |
| `ENTITY_METRICS_MAX_BUFFERED_ROWS_PER_TENANT` | Cap on distinct rollup rows one tenant may hold in the buffer (minimum `100`), so a single tenant cannot use up the share of the others; the effective cap is the lower of this and `ENTITY_METRICS_MAX_BUFFERED_ROWS`. Excess new rows are dropped and counted per tenant | `10000` |
| `TRACING_STALE_SESSION_MINUTES` | A traced session still `in_progress` this many minutes after its last activity is marked `abandoned` (minimum `5`). An abandoned session is not an error | `360` |
| `TRACING_FINALIZER_INTERVAL_MS` | How often stale traced sessions are swept (minimum `10000`) | `300000` |
| `ALERT_CHANNEL_TIMEOUT_MS` | Per-channel timeout when delivering an alert notification: webhook, Slack, Teams and PagerDuty (minimum `1000`) | `10000` |
| `ALERT_DEFAULT_RULES_ON_CREATE` | New projects and the Default Project of a new workspace get the five default [alert rules](../api/alerts.md#the-default-set) (the default set of the rule templates). `false` turns that default off; a project can still add them from **Alerts → Templates**, and a create request that sends `defaultAlertRules: true` still gets them | `true` |

OTLP sessions are closed earlier than the stale window: one that has been quiet for 10 minutes (or the stale window, whichever is shorter) is finalized as `success` or `error` instead of `abandoned`. The 10 minutes are fixed.

### Data Retention

How long logs are kept and how the central retention engine runs. See [Data Retention](/guide/data-retention) for the data classes, presets and the settings screen.

| Variable | Description | Default |
|----------|-------------|---------|
| `RETENTION_ENGINE_ENABLED` | Scheduled sweeps; with `false` only a manual purge runs | `true` |
| `RETENTION_DRY_RUN` | Sweeps only count what they would delete. Turn off after checking `npm run retention:inventory` | `true` |
| `RETENTION_ENFORCE_CLASSES` | While `RETENTION_DRY_RUN` is on, these classes (comma-separated, e.g. `content`) act anyway. An unknown class refuses start-up | — |
| `RETENTION_ENFORCE_TENANTS` | Pilot tenants: `slug:class,class;slug2:class`. Classes enforced for that tenant (slug or database name) on top of `RETENTION_ENFORCE_CLASSES` | — |
| `RETENTION_INTERVAL_SECONDS` | How often the cluster-wide tick queues one sweep per tenant (minimum `60`) | `3600` |
| `RETENTION_BUDGET_SECONDS` | How long one sweep slice runs before it queues its continuation (`10`–`840`) | `240` |
| `RETENTION_BATCH_SIZE` | Rows per delete or redact batch (`50`–`5000`) | `500` |
| `RETENTION_SHORTEN_DELAY_HOURS` | A shortened duration applies this many hours after it is saved (`0`–`168`) | `24` |
| `RETENTION_AUDIT_MIN_DAYS` | Floor for the `audit` class (minimum `30`) | `365` |
| `RETENTION_RECORDS_DAYS` | How long destruction records are kept (minimum `1095`) | `1095` |
| `RETENTION_<CLASS>_DAYS` | Deployment default for one class: `CONTENT`, `TELEMETRY`, `TRACE`, `JOBS`, `METRICS`, `ALERTS`, `AUDIT`, `USAGE`, `RESULTS`, `CONVERSATIONS` (unset: chat history is kept until the user deletes it) | the class default |
| `RETENTION_<CLASS>_MAX_DAYS` | Deployment cap for one class (same class names): lowers the ceiling (the class maximum on hosted deployments, 3650 days on-prem, where no class maximum applies) for every tenant policy and per-entity setting (gateway request and content days, agent attachment days). Never below the class floor | unset |
| `RETENTION_PLAN_DOWNGRADE_GRACE_DAYS` | Days a lower retention cap waits before it shortens anything: a plan cap, or any new cap over gateway and agent settings (`0`–`90`) | `14` |
| `TENANT_OFFBOARDING_WINDOW_DAYS` | Export window of a tenant deletion that names none, before the workspace is closed and purged (`0`–`365`). See [Tenant offboarding](/guide/data-retention#tenant-offboarding) | `30` |
| `TENANT_OFFBOARDING_BILLING_YEARS` | How long a deleted tenant's billing records (credit ledger, monthly plan meters) are kept (`1`–`30`) | `10` |

### Logging

| Variable | Description | Default |
|----------|-------------|---------|
| `LOG_LEVEL` | Log level: `error`, `warn`, `info`, `debug` | `debug` (dev) / `info` (prod) |
| `LOG_FORMAT` | Output format: `json`, `pretty` | `pretty` (dev) / `json` (prod) |
| `LOG_REQUEST_BODY` | Log request bodies | `false` |
| `LOG_RESPONSE_BODY` | Log response bodies | `false` |

### CORS

| Variable | Description | Default |
|----------|-------------|---------|
| `CORS_ENABLED` | Enable CORS for client API | `false` |
| `CORS_ALLOWED_ORIGINS` | Comma-separated allowed origins (exact origins or `*.example.com`). Besides the client API's CORS answer, these are the extra browser origins that may open the console's cookie-authenticated WebSockets (realtime playground, live session monitor, sandbox and Device Center terminals) and send it cookie-authenticated writes (`POST`, `PUT`, `PATCH`, `DELETE` to the console API), next to the console's own host and `APP_URL`; a page on any other origin is refused, with `CORS_ENABLED` on or off. API-token clients and clients that send no `Origin` are not affected. | — |
| `CORS_MAX_AGE` | Preflight cache duration (seconds) | `86400` |

### SMTP (Email)

| Variable | Description | Default |
|----------|-------------|---------|
| `SMTP_HOST` | SMTP server host | `smtp.gmail.com` |
| `SMTP_PORT` | SMTP server port | `587` |
| `SMTP_SECURE` | Use TLS | `false` |
| `SMTP_USER` | SMTP username | — |
| `SMTP_PASS` | SMTP password | — |
| `SMTP_FROM` | From address | Falls back to `SMTP_USER` |
| `SENDGRID_API_KEY` | SendGrid API key; used through SendGrid SMTP when `SMTP_*` credentials are absent | — |
| `SENDGRID_FROM_EMAIL` | Verified SendGrid sender address | — |

### Application

| Variable | Description | Default |
|----------|-------------|---------|
| `APP_URL` | Server public application URL used in emails and generated links | `http://localhost:3000` |
| `NEXT_PUBLIC_APP_URL` | Legacy fallback for `APP_URL` | `http://localhost:3000` |
| `SHUTDOWN_TIMEOUT_MS` | Graceful shutdown timeout | `15000` |
| `TRACING_MAX_BODY_SIZE_MB` | Max tracing payload size | `10` |
| `HEALTH_ENDPOINT_ENABLED` | Enable health endpoints | `true` |
| `PROVIDER_RUNTIME_CACHE_TTL_SECONDS` | Runtime pool entry TTL. `0` turns expiry off (entries are still replaced when a provider's configuration changes). | `300` |
| `PROVIDER_RUNTIME_DISPOSE_GRACE_SECONDS` | How long an evicted runtime keeps its connections open before they are closed, so a request that still holds it can finish. `0` closes immediately. See [Runtime Pool](/guide/core-runtime-pool). | `300` |

### Portal Address

Enterprise portals open at `/p/{portalKey}` on the Console host. With one of these settings they get an address of their own, and `/p` links are sent on to it.

| Variable | Description | Default |
|----------|-------------|---------|
| `PORTAL_BASE_DOMAIN` | Each workspace's portals at `https://<workspace slug>.<base>/{portalKey}`, with the portal chooser at `/`. Needs a wildcard DNS record and certificate for `*.<base>`. Must not contain the Console host (`APP_URL`). | *(empty)* |
| `PORTAL_HOST` | One fixed host without a wildcard, for example `assistant.example.com`. Must not be the Console host. | *(empty)* |
| `PORTAL_HOST_TENANT` | The slug of the workspace `PORTAL_HOST` serves. Empty: the workspace of the person's session, as `/p` does. | *(empty)* |

People still sign in on the Console host (password, LDAP and SSO are unchanged, so identity providers need no new redirect URI). The portal host keeps its own session cookie, and signing out there also ends the Console session.

### Files

| Variable | Description | Default |
|----------|-------------|---------|
| `FILE_UPLOAD_MAX_MB` | Largest single file an upload may carry, in MB. An upload request body may be that size as base64 plus 64 KiB. Stored files are read back (download, preview, zip) up to the larger of twice this value and 100 MB. | `50` |
| `FILE_UPLOAD_ALLOWED_MIME_TYPES` | Comma-separated allow-list of content types; `image/*` style wildcards work. An upload of another type is refused with `415`. Empty allows any type. | *(empty)* |

See [Files](/guide/files#limits) for the other limits of the Document Store.

### Document text extraction (OCR)

These apply only where a Knowledge Engine module, an agent, an upload or a crawler turns OCR on; with OCR off nothing here is used.

| Variable | Description | Default |
|----------|-------------|---------|
| `OCR_DEFAULT_LANGUAGES` | Languages (ISO 639-1) the local engine reads when a setting names none. The bundled data covers `tr` and `en`. | `tr,en` |
| `OCR_MAX_PAGES` | Pages read by OCR per document when a setting names no limit. | `100` |
| `OCR_MAX_PAGES_LIMIT` | The largest page limit a setting may ask for. | `500` |
| `OCR_MODEL_CONCURRENCY` | Concurrent calls to an OCR or vision model inside one document. | `4` |
| `OCR_LOCAL_CONCURRENCY` | Pages recognised in parallel inside one document by the local engine. | `1` |
| `OCR_LOCAL_MAX_DOCS` | Documents the local engine reads at once per node. | `1` |
| `OCR_CALL_TIMEOUT_MS` | One OCR call (a page, an image or a whole-document request). | `180000` |
| `OCR_DOCUMENT_TIMEOUT_MS` | A whole document read by a job. When it is reached the document keeps its native text and a warning is recorded. | `900000` |
| `OCR_INLINE_TIMEOUT_MS` | A whole document read while the request waits. | `120000` |
| `OCR_TESSDATA_DIR` | Directory with `<lang>.traineddata.gz` files for the local engine. Empty uses the bundled Turkish and English data. | *(empty)* |

## Config Source Abstraction

The config module uses a `ConfigSource` interface, making it easy to swap between ENV-based and database-backed configuration:

```typescript
interface ConfigSource {
  readonly name: string;
  get(key: string): string | undefined;
}
```

The default `EnvConfigSource` reads from `process.env`. You can replace it:

```typescript
import { setConfigSource } from '@/lib/core/config';

setConfigSource(myDatabaseConfigSource);
```

## Validation

At startup, critical configuration is validated:

```typescript
const cfg = getConfig();
const errors = validateConfig(cfg);
// Checks: MONGODB_URI required, JWT_SECRET required (min 32 chars),
// PROVIDER_ENCRYPTION_SECRET required (min 32 chars, different from JWT_SECRET),
// REDIS_URL required when CACHE_PROVIDER=redis, etc.
```

Every error is logged. In production the server then refuses to start. In any other environment it keeps running and logs a warning that some features may not work, except for the settings below.

Some settings take one of a fixed list of values and are read strictly: those that decide where data goes (`DB_PROVIDER`, `DEPLOYMENT_MODE`, `QUEUE_PROVIDER`, `CACHE_PROVIDER`, `RATE_LIMIT_PROVIDER`) and those that decide how strict a security check is (`REGISTRATION_MODE`, `DB_TENANT_SCOPE_MISMATCH`, `PROVIDER_RUNTIME_GUARD`, `CRAWLER_RESOLVED_PRIVATE_POLICY`, and `PG_SSL` with `DB_PROVIDER=postgres`). `PG_STATEMENT_TIMEOUT_MS` is read strictly too: digits only, in milliseconds (default 60000, 0 turns it off), so `60s` stops startup instead of being read as 60 ms.
- Unset or blank keeps the default listed for the setting.
- A value is matched without surrounding blanks and in any case. One written differently from the listed value is used, and startup logs a warning with the value to write instead. `DB_PROVIDER` also accepts `mongo` for `mongodb`.
- Any other value stops startup in every environment, with the accepted values in the message.
- A script that reads the configuration without this startup check reads an unrecognised security setting as its strictest value: `disabled`, `error`, `enforce`, `refuse` and `require` respectively.

## Example `.env.local`

### SQLite mode (default, zero dependencies)

```bash
# Required
JWT_SECRET=your-secret-key-must-be-at-least-32-chars
PROVIDER_ENCRYPTION_SECRET=another-secret-key-of-at-least-32-chars

# Database (SQLite is the default — no MongoDB needed)
# DB_PROVIDER=sqlite
# SQLITE_DATA_DIR=./data

# Cache
CACHE_PROVIDER=memory

# Logging
LOG_LEVEL=debug
LOG_FORMAT=pretty

# CORS (for client SDKs)
CORS_ENABLED=true
CORS_ALLOWED_ORIGINS=http://localhost:3001,http://localhost:5173
```

### MongoDB mode

```bash
# Required
JWT_SECRET=your-secret-key-must-be-at-least-32-chars
PROVIDER_ENCRYPTION_SECRET=another-secret-key-of-at-least-32-chars

# Database
DB_PROVIDER=mongodb
MONGODB_URI=mongodb://localhost:27017

# Cache
CACHE_PROVIDER=memory
# REDIS_URL=redis://localhost:6379

# Logging
LOG_LEVEL=debug
LOG_FORMAT=pretty

# CORS (for client SDKs)
CORS_ENABLED=true
CORS_ALLOWED_ORIGINS=http://localhost:3001,http://localhost:5173

# SMTP (optional)
# SMTP_HOST=smtp.gmail.com
# SMTP_USER=your@email.com
# SMTP_PASS=your-app-password
```
