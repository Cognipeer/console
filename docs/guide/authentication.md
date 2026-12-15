# Authentication

The gateway supports two authentication mechanisms: JWT-based session auth for the dashboard and API token auth for client APIs. Authentication says who is calling; what the caller may do is decided by the policy engine, described in [Authorization](/guide/authorization).

## Authentication Modes

| Mode | Used For | Mechanism |
|------|----------|-----------|
| JWT Session | Dashboard UI | HTTP-only cookie |
| API Token | Client APIs (`/api/client/v1/*`) | `Authorization: Bearer <token>` |

## JWT Session Authentication

### Login Flow

1. User submits slug + email + password to `POST /api/auth/login`
2. Server finds tenant by slug, switches to tenant database
3. Validates email/password against stored bcrypt hash
4. Generates JWT with user info, license features, and tenant data
5. Sets HTTP-only cookie (`token`)
6. Returns user profile

Without a slug the account is found through the cross-tenant user directory
(every account write keeps it current). By default (`AUTH_LOGIN_TENANT_SCAN=true`) the
address is also looked up in every tenant database the directory does not list for it
(unless the workspace the sign-in is for has already opened), and an account found that
way is added to the directory. This legacy lookup stays on for this
release because the directory can be incomplete for older accounts; it will default to
off in a later release. Set `AUTH_LOGIN_TENANT_SCAN=false` to turn it off now.

An address can have accounts in more than one workspace. The password is tried in
each of them, and `workspace` (a slug: the login page passes `/login?workspace=`, which
a portal's own address and a failed single sign-on set) names the workspace the sign-in
is for:

- When the password opens that workspace, it is opened. The named workspace is looked
  up by its slug, also when the directory does not list it.
- When the password opens exactly one workspace, the address has no account in the
  named one (or none is named) and every workspace could be read, that workspace is
  opened. A workspace that could not be read (a database error) never lets another one
  open on its own.
- Otherwise nothing is opened: the answer is `409` with `code: "workspace_choice_required"`
  and `workspaces` (`slug` and `name`) listing **only** the workspaces this password opens.
  The client sends the same email and password again with the chosen slug as `workspace`.
  A wrong password is always a plain `401` that names no workspace.

A single sign-on that fails sends the person back to
`/login?ssoError=<code>&returnTo=…&workspace=…`, keeping the page they were going to and
the workspace the sign-in was for (the connection's workspace once the identity provider
has vouched for the person, otherwise the login page's own hint), and `prompt=login` when
the login page had it.

`/login` passes straight on when the browser already has a session, unless the sign-in is
for another workspace: with `prompt=login`, or a `workspace` other than the session's
(`GET /api/auth/session` returns it as `tenantSlug`), it shows the form for that workspace
instead.

Sign-ins and sign-ups are logged with an outcome code (`Sign-in finished` / `Sign-in
refused` / `Sign-in needs a workspace choice` / `Sign-up finished` on `api:auth`,
`SSO sign-in refused` on `api:sso`), the authenticator, and workspace and account ids:
never an email address, a password or a token.

The body fields (`email`, `password`, `slug`, `workspace`) must be strings of a
bounded length; anything else is answered with `400` (`invalid_body`). Sign-in
attempts are limited per client address and, in addition, per account and
client address (`AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS` failed sign-ins, 20 in 15 minutes by
default, counted across replicas when `RATE_LIMIT_PROVIDER=redis`). Successful
sign-ins do not count. The per-address limits of sign-in, sign-up, password reset and
session issuance are counted across replicas the same way; without
`RATE_LIMIT_PROVIDER=redis` each replica counts on its own. Password-reset requests are
also limited per account (3 an hour, whatever the client address): past that the answer
stays the same generic one and no mail is sent.

Changing or resetting a password ends every session issued before the change:
the next request of such a session is answered with `401` (`session_expired`) and
its cookies are cleared. The session that changed the password receives a new
cookie and carries on. `AUTH_PASSWORD_CHANGE_ENDS_SESSIONS=false` keeps earlier
sessions valid until they expire (a startup warning is logged).

An account that single sign-on (OIDC) or LDAP signs in does not sign in with a
password here, and has no password to change or reset. When such a sign-in takes
over an account that had a password (a sign-up, an invitation), that password is
retired and the sessions issued before end, as for a password change. The
workspace owner is the exception: the owner keeps a password, and can change and
reset it, so the workspace can still be reached when the identity provider cannot.

### Registration Flow

1. User submits company name, slug, name, email, password to `POST /api/auth/register`
2. Server creates tenant with the given slug
3. Creates a new `tenant_{slug}` database
4. Creates user as owner with hashed password
5. Assigns default license (FREE)
6. Generates JWT and sets cookie
7. Sends welcome email

### JWT Payload

```typescript
{
  userId: string;
  email: string;
  role: 'owner' | 'admin' | 'project_admin' | 'user';
  tenantId: string;
  tenantSlug: string;
  tenantDbName: string;
  licenseType: string;
  features: string[];
}
```

The JWT is signed using the `jose` library (Edge Runtime compatible) with `JWT_SECRET`, algorithm `HS256`, and only `HS256` is accepted when it is verified. The password-reset, invitation and SSO state tokens are signed with the same secret and carry a `purpose` claim; a token with a `purpose` is never accepted as a session. Sessions, reset links and SSO state issued before this check was added keep working.

### Cross-site requests

The session is a cookie, and a browser attaches a cookie to a request that any page starts. A state-changing request
(`POST`, `PUT`, `PATCH`, `DELETE`) to the console API that only the session cookie vouches for is therefore refused
with `403` and `"code": "cross_site_request"` when the browser says it comes from another site:
`Sec-Fetch-Site: cross-site`, or an `Origin` that is not the host the console is served from (`Host`,
`X-Forwarded-Host`), the host of `APP_URL`, or an entry of `CORS_ALLOWED_ORIGINS` (the opaque `Origin: null` never
is). `Sec-Fetch-Site: same-origin` always passes, since a page cannot set it.

Not affected: reads (`GET`, `HEAD`, `OPTIONS`); a request that carries an `Authorization` header or an API key; a
request that sends neither `Origin` nor `Sec-Fetch-Site` (curl, SDKs, servers); a request without a session cookie;
and the routes that need no session (sign-in and password reset, single sign-on, webhooks, the public and the client
APIs, whose browser access is governed by CORS). If the console is reached under a second hostname, add it to
`APP_URL` or `CORS_ALLOWED_ORIGINS`. The cookie-authenticated WebSockets follow the same rule. The console API still
accepts `text/plain` bodies, because file uploads send the file's own type (a `.txt` file is `text/plain`); the
cross-site check is what stops a form post, not the body parser.

### Middleware Processing

The global middleware (`src/middleware.ts`) processes every request:

```
Request → Is public path? → Pass through
        → Is client API? → Skip cookie auth (Bearer handled in route)
        → Extract cookie → Verify JWT → Check license endpoint access
        → Inject headers → Forward to route handler
```

Headers injected for authenticated requests:

| Header | Content |
|--------|---------|
| `x-user-id` | User ObjectId |
| `x-user-email` | User email |
| `x-user-role` | `owner`, `admin`, `project_admin`, `user` |
| `x-tenant-id` | Tenant ObjectId |
| `x-tenant-slug` | Tenant slug |
| `x-tenant-db-name` | `tenant_{slug}` |
| `x-license-type` | License tier |
| `x-features` | JSON array of feature flags |
| `x-request-id` | Request UUID |

### Public Paths

These paths skip authentication:

- `/login`, `/register`
- `/api/auth/*`
- `/api/health/*`

## API Token Authentication

For programmatic access, tenants create API tokens through the dashboard. These tokens authenticate requests to `/api/client/v1/*` endpoints.

Tokens are managed under **API Tokens**. Each row shows the label, creation date, and last-used timestamp; the full secret is shown only once at creation time. The page lists **your own tokens only**, whatever your role: an administrator does not see anybody else's there.

![API Tokens](/screenshots/authentication/01-api-tokens.png)

Owners and admins manage other people's tokens, and the tokens of service accounts, under **IAM center → Principals → API tokens** (or from a person's drawer). They do so "never upward": an admin reaches every token but the owner's, and a project admin only those of service accounts in the projects they belong to. A token authorizes as its owner, so what it may do is capped by its owner's permissions and its own scope.

### Usage

```bash
curl -X POST https://gateway.example.com/api/client/v1/chat/completions \
  -H "Authorization: Bearer cpeer_abc123..." \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4", "messages": [{"role": "user", "content": "Hello"}]}'
```

### requireApiToken Helper

All client API routes use the `requireApiToken` helper:

```typescript
import { requireApiToken, ApiTokenAuthError } from '@/lib/services/apiTokenAuth';

export async function POST(request: NextRequest) {
  try {
    const ctx = await requireApiToken(request);
    // ctx.token, ctx.tokenRecord, ctx.tenant
    // ctx.tenantId, ctx.tenantSlug, ctx.tenantDbName
    // ctx.projectId, ctx.user
  } catch (error) {
    if (error instanceof ApiTokenAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    throw error;
  }
}
```

### Token Validation Flow

1. Extract Bearer token from `Authorization` header
2. Check cache (SHA-256 hash key, 60s TTL) — it holds the token record and tenant only
3. On cache miss: query database, resolve tenant
4. Reject an expired token (`401`)
5. Reject a call from outside the token's IP allowlist (`403`, `ip_not_allowed`)
6. Switch to tenant database
7. Resolve the token owner fresh on every request and reject a missing or disabled owner (`401`)
8. Ensure default project exists and resolve the token's project (the default project when the token has none)
9. Check that the owner can access that project (every request, never cached); otherwise `403`
10. Fire-and-forget: update `lastUsed` timestamp
11. Return `ApiTokenContext`
12. The route's authorization gate decides what the token's owner, scope and project allow (see [Authorization](/guide/authorization))

### Project Access

A token is bound to a project and authorises as its owner inside it, so the owner has to be able to work in that project. The rule is the one the dashboard uses:

| Token owner | Access to the token's project |
|-------------|-------------------------------|
| `owner`, `admin` | Every project |
| `project_admin`, `user` | Projects they are a member of: a project membership, an entry in the user's legacy project list, or a group assigned to the project |
| Login-disabled (programmatic) user | The token is the grant: it was minted for that project by an administrator, so no membership is consulted |

A token without a project works in the default project and is checked against it.

The check reads live data on every request and is not part of the auth cache, so adding or removing a member, or changing a group's project assignment, applies to that user's tokens on the next call. Add the member back and the same token works again.

Minting a token for another user (`POST /api/tokens` with `userId`, `POST /api/client/v1/users/{id}/tokens`) is refused with `400` when that user can log in but cannot access the project. Because no membership is consulted for a login-disabled user, removing such a user from a project it is a member of deletes the tokens it holds for that project instead; a token minted for an account that is not a member is revoked by deleting the token.

### Token Properties

| Field | Description |
|-------|-------------|
| `token` | The raw token string |
| `userId` | Owning user |
| `tenantId` | Owning tenant |
| `projectId` | Scoped project (optional); the owner must have access to it, see [Project Access](#project-access) |
| `servicePermissions` | Least-privilege scope that caps the owner's permissions, group grants included (optional) |
| `expiresAt` | Expiration date (optional) |
| `allowedIpRanges` | CIDR ranges the token may be used from (optional, see below) |
| `requireUserToken` | `true` = the token is only served on behalf of a verified person (optional, see [Requiring a user token](#requiring-a-user-token)) |
| `lastUsed` | Last usage timestamp |

### Expiry and the tenant token policy

A token may carry an expiry (`expiresAt`). An organization can make that
mandatory and cap how long a token may live under **IAM center →
Settings → API tokens** (the `GET/PUT /api/iam/settings` API):

| Setting | Meaning |
|---------|---------|
| `maxLifetimeDays` | No token may be set to expire later than this many days after it was created. `null` = no maximum. |
| `requireExpiry` | Every new token must have an expiry. A maximum lifetime implies it. |

The policy is checked when a token is created and when its expiry is extended
(the lifetime is counted from the token's creation, so a token cannot be renewed
forever; it has to be replaced). Shortening an expiry is always accepted. Tokens
that already exist keep working; the ones outside the policy are flagged
(`exceedsTenantPolicy`) in the token list so they can be rotated. The checks run
on every route that creates a token: `POST /api/tokens`,
`POST /api/projects/:projectId/tokens` and `POST /api/client/v1/users/:id/tokens`.

```bash
# create a token that expires in 30 days and only works from two networks
curl -X POST https://gateway.example.com/api/tokens \
  -H "Content-Type: application/json" --cookie "token=..." \
  -d '{"label": "ci", "expiresInDays": 30, "allowedIpRanges": ["203.0.113.0/24", "2001:db8::/32"]}'
```

`expiresAt` (ISO 8601, or `null` for "never") and `expiresInDays` (counted on the
server clock) are two ways to say the same thing; send one of them. A refusal is
a `400` with a stable `code`: `token_expiry_required`, `token_expiry_too_long`
(`details.latestExpiresAt` says how far it may go), `token_expiry_invalid`, or
`policy_unavailable` (`503`, the policy could not be read; nothing is created).
`GET /api/tokens/policy` returns the rules for a form; `PUT /api/tokens/:id`
edits a token's `label`, `expiresAt` / `expiresInDays`, `allowedIpRanges` and `requireUserToken`.
A change to the expiry or the allowlist is written to the audit log with the old
and the new value (service `tokens`, event `token.restrictions.updated`), next to
the regular request row, and takes effect on the very next call.

### IP allowlists

`allowedIpRanges` is a list of IPv4 / IPv6 ranges in CIDR notation (a bare
address means a single host; at most 100 entries). A token with a list only
authenticates from an address inside one of the ranges. Any other call is
refused with:

```json
{ "error": "API token is not allowed from this IP address", "code": "ip_not_allowed" }
```

with status `403` (OpenAI- and Anthropic-compatible routes use their own error
envelope with the same status and code). A token without a list, which includes
every token created before the feature, is unrestricted. Refusals are written to
the audit log (service `tokens`, action `security`, outcome `denied`, at most one
row per token and address per minute).

The address that is matched is one the server can vouch for. With
`TRUSTED_PROXIES` set it is the address Fastify resolves through those proxies:
the connection address, or the forwarded one **only** when the connection comes
from a listed proxy, taking the entry the proxy itself appended (anything a
client wrote to the left of it is ignored). With `TRUSTED_PROXIES` unset (the
default) forwarded headers are not used for IP rules at all: the connection
address is matched, so a caller cannot claim an allowed address. The
`X-Forwarded-For`, `X-Real-IP` and `Forwarded` headers are never read directly.
Behind a reverse proxy or load balancer set `TRUSTED_PROXIES` to its address,
otherwise every caller looks like the proxy and an allowlist never matches; the
console says so next to the allowlist. The same address is used for the `ip`
condition of Authorization policies.

A token that mints another token (`POST /api/client/v1/users/:id/tokens`) cannot
widen its own network scope: the new token inherits the minting token's ranges
unless it asks for a subset of them.

### Acting for a user

An application that signs its own users in can send a signed statement about the person a call is for in the `X-Cognipeer-User-Token` header, next to its API token:

```bash
curl https://gateway.example.com/api/client/v1/models \
  -H "Authorization: Bearer cpeer_abc123..." \
  -H "X-Cognipeer-User-Token: eyJhbGciOiJSUzI1NiIs..."
```

Two forms are accepted and equivalent: this two-header form, and a [single combined `Authorization` value](#one-header-the-combined-credential) for SDKs that can only set an API key. The call then runs as that person (their access, limits and name in the logs), capped by the token's scope and project; the person must be able to open that project themselves, or the call is refused with `403` and `code: "project_not_accessible"`. The token must be set up for it by an owner or admin; sending the header to a token that is not set up is refused with `401` and `code: "delegation_not_enabled"`, never answered as the token's owner. See [Acting for a user](/guide/authorization#acting-for-a-user-verified-identity).

#### One header: the combined credential

Most SDKs (OpenAI, Anthropic and similar) take a single "API key" and send it as `Authorization: Bearer <key>`; they offer no way to add a second header. For those, put both values in the key, joined by `~`:

```
Authorization: Bearer <api token>~<user token>
```

```bash
curl https://gateway.example.com/api/client/v1/models \
  -H "Authorization: Bearer cpeer_abc123...~eyJhbGciOiJSUzI1NiIs..."
```

```python
from openai import OpenAI

client = OpenAI(
    base_url="https://gateway.example.com/api/client/v1",
    api_key=f"{console_api_token}~{user_id_token}",  # SDK sends it as the Bearer value
)
```

`~` can occur in neither part (an API token is `cpeer_` plus hex; a user token is a JWT, whose characters are `A-Z a-z 0-9 - _ .`), so the split is unambiguous. The console splits the value at the door and then treats the two halves exactly as if they had arrived in the two headers: the first is authenticated as the API token, the second is verified as the statement, with every rule above. A combined credential is no weaker and no stronger than sending both headers.

- A plain API token (no `~`) behaves as before.
- Sending the combined form **and** `X-Cognipeer-User-Token` is refused (`400`, `code: "invalid_combined_credential"`): two statements about who the call is for are never reconciled by guessing.
- An empty half or more than one `~` is refused with the same code.
- The user token is short-lived by design; with an SDK, refresh the key (for example per request or through the SDK's key callback) before it expires. Treat the whole value as a secret and never log it.
- Applies to the client API (`/api/client/v1/*`).

#### Requiring a user token

Set `requireUserToken: true` on a token (when creating it, through `PUT /api/tokens/:id`, or with the switch under **IAM center → API tokens → Acting for users**) and it is only served on behalf of a verified person. A call without a user token (neither `X-Cognipeer-User-Token` nor the combined `Authorization` value) is refused with `401` and `code: "user_token_required"`; the token's owner is never the fallback. Use it for tokens that live inside an application that signs its users in, so a leaked token alone cannot call the API.

- Set up [Acting for a user](#acting-for-a-user) for the token too. A required token whose delegation is missing or switched off refuses every call (`401 delegation_not_enabled`): the requirement outlives the configuration it depends on.
- A required token is refused (`403 user_token_required`) by the few endpoints that cannot act for a user (they answer `user_token_not_supported` to a token that sends the header), and by the AI App Gateway.
- A required token that mints another token (`POST /api/client/v1/users/:id/tokens`) passes the requirement on; asking for `requireUserToken: false` there is refused (`403 user_token_requirement_inherited`).
- Switching the flag takes effect at once on the node that saved it and within a minute on the others (the token record is cached for up to 60 seconds); the change is written to the audit trail.
- Keep the user token short-lived (`maxTokenAgeSeconds` on the delegation) and the audience specific to this application.

### Header credential for MCP servers

A client that cannot send `Authorization: Bearer <token>` can authenticate to an MCP server in a custom header instead. Claude's custom connectors are the usual case: they take one "API key" and send it in a header. An MCP server switches this on for itself (off by default), names the header, and takes either of two credentials:

- **An API token in the header.** The value is the raw token with no `Bearer`, on the three MCP protocol routes of the client API (`POST …/message`, `POST …/sse`, `GET …/sse`). The token must be **limited to exactly that server** (`allowedMcpServerIds`) **and to the MCP service** (`servicePermissions` is set and grants nothing on any service other than `mcp`; a token without a scope inherits everything its owner may do and is not accepted here). A token that may use the server but is broader than that is refused with `403` and `code: "mcp_header_token_not_scoped"`. A token limited to another server, or one that cannot reach this server, gets the usual `401 Invalid API token`, as does every other refusal (the setting is off, another header name, an unknown server), so the answer never says whether a server exists. Everything else about the token applies as for a Bearer call: expiry, [IP allowlist](#ip-allowlists), project, scope and the owner's permissions. `Authorization: Bearer` wins when both are sent.
- **A connector secret** of the server's own, on a separate address (`/api/public/mcp/connect/<tenantId>/<serverId>/…`). It is not an API token: it belongs to one server, runs as a connector with no person behind it, and is stored only as a keyed hash.

Everyone who uses a connector shares its credential, so calls cannot be told apart by person: with an API token they are attributed to the token's owner. Create a dedicated token for each connector, limited to its server and to the MCP service, with an expiry. Names that HTTP or the platform uses (`Authorization`, `Cookie`, `X-Forwarded-*`, …) cannot be chosen as the header, and the header is never forwarded or logged. See [Connecting Claude and other single-header clients](/api/mcp#connecting-claude-and-other-single-header-clients) for the setting, the addresses, rotation and the audit trail.

### Permission denials

A call that the permission gate refuses (the caller's level on the route's
service is below what the route needs) is answered with `403`. `error` is the
human-readable reason, and structured fields sit next to it, so a client that only
shows `body.error` (the SDKs and the dashboard do) still shows the reason:

```json
{
  "error": "Forbidden: mcp requires write permission",
  "message": "Forbidden: mcp requires write permission",
  "code": "forbidden",
  "service": "mcp",
  "required": "write",
  "decisionId": "7c0f6b2e-5d1a-4c1e-9a53-0d9b8a1f2e44"
}
```

`decisionId` identifies this refusal and is repeated in the `X-Decision-Id`
header: `GET /api/iam/decisions/:decisionId` resolves it to the audit row and a
ready-to-run access check (IAM center, **Access check**). A route that carries no
authorization declaration is refused with `code: "route_not_declared"`, and a
token with a service scope is refused on the tenant-wide `/api/metrics` export;
both put the reason in `error` as well. The OpenAI- and Anthropic-compatible
routes keep their own error envelopes: the reason is `error.message`, OpenAI
routes add `error.code`, and both carry the decision id as `error.decision_id`.

When the engine cannot decide a request at all, the answer is `503` with
`code: "authorization_unavailable"` and a `Retry-After` header, never an allow.
[Authorization](/guide/authorization#when-authorization-is-unavailable) describes
that case, the readiness check and the owner's safety rule.

## License-Based Feature Control

Features are controlled through a license system defined in `src/config/policies.json`:

```typescript
import { LicenseManager } from '@/lib/license/license-manager';

const hasAccess = LicenseManager.hasFeature(licenseType, 'LLM_CHAT');
const canAccessEndpoint = LicenseManager.hasEndpointAccess(licenseType, '/api/models');
```

### License Tiers

| Tier | Features | Request Limit |
|------|----------|---------------|
| FREE | 16 features | 1,000/month |
| STARTER | 10 features | 10,000/month |
| PROFESSIONAL | 14 features | 100,000/month |
| ENTERPRISE | All features | Unlimited |
| ON_PREMISE | All features | Unlimited |

### Feature Endpoint Mapping

Each feature in `policies.json` maps to API endpoint patterns:

```json
{
  "LLM_CHAT": {
    "name": "LLM Chat",
    "endpoints": ["/api/chat/*", "/api/client/v1/chat/*"]
  }
}
```

The middleware checks these mappings automatically.

## User Roles

| Role | Scope |
|------|-------|
| `owner` | Full tenant control |
| `admin` | Manage users and settings |
| `project_admin` | Manage assigned projects |
| `user` | Access assigned projects only |

A role sets the default level of every service; per-user permissions, group
grants, project member permissions and token scopes refine it. How they combine
is in [Authorization](/guide/authorization#the-settings-you-maintain).

## Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `JWT_SECRET` | — | **Required**. Secret for JWT signing |
| `JWT_EXPIRES_IN` | `7d` | JWT expiration duration |
| `PROVIDER_ENCRYPTION_SECRET` | — | **Required**. Key that encrypts stored provider credentials at rest. Min 32 chars, must differ from `JWT_SECRET` |
| `AUTH_LOGIN_ACCOUNT_MAX_ATTEMPTS` | `20` | Failed sign-ins one account may have from one client address in 15 minutes. `0` turns the per-account limit off |
| `AUTH_PASSWORD_CHANGE_ENDS_SESSIONS` | `true` | Changing or resetting a password ends the sessions issued before it. `false` keeps them valid until they expire and logs a startup warning |
| `AUTH_LOGIN_TENANT_SCAN` | `true` | Legacy: a sign-in without a slug also searches every tenant database the user directory does not list for the address (and adds an account found there to the directory). Will default to `false` in a later release; a startup note is logged while it is on |
| `TRUSTED_PROXIES` | — (unset: forwarded headers are not used for authorization) | Comma-separated IPs / CIDRs of the reverse proxies or load balancers allowed to set `X-Forwarded-For`. Set it whenever the console runs behind one: the client address that token IP allowlists, the IP condition of policies, rate limits and audit logs use depends on it. In production a startup warning is logged while it is unset. See [Authorization](/guide/authorization#client-address-and-trusted-proxies). |
