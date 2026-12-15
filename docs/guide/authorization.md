# Authorization

One policy engine decides every request, in every workspace, from the first request. There is no mode to switch on and nothing to enable: the settings you already maintain are turned into decisions by a fixed set of built-in policies, and custom policies handle the exceptions.

This page is the model. For signing in and API tokens see [Authentication](/guide/authentication); to move an existing installation to this release see [Upgrading to the policy engine](/guide/upgrading-to-the-policy-engine).

[[toc]]

## How a request is decided

```text
 settings you maintain              built-in policies                  your own policies
 ─────────────────────              ─────────────────                  ─────────────────
 workspace role                     six allow rules turn the           allow or deny exceptions;
 own service permissions            effective level of a person   →    a deny always wins, an allow
 group grants                  →    or token into allow / deny         never goes beyond the
 project member permissions         per service and level              boundaries
 API token scope                    six boundaries that no
                                    custom policy can cross
```

A request is allowed only when something allows it and nothing denies it. You do not have to write a policy to get a working system: roles, group grants, project permissions and token scopes already decide everything. Custom policies add to that, they do not replace it.

Every API route states how it is authorized:

| Declaration | Meaning |
|---|---|
| a **service** | The caller needs a level on that service (`models`, `prompts`, `agents`, ...). A read-only call (`GET`, `HEAD`, `OPTIONS`) needs `read`; anything else needs `write`; on an administration service a change needs `admin`. Most routes are this kind. |
| **authenticated** | Any signed-in person or valid API token of the workspace. The handler may still filter what the caller sees. |
| **self** | The handler authenticates the caller itself (signed links, machine tokens, shared secrets). |
| **public** | No authentication (sign-in, health checks). |

A route that declares nothing is refused with `403` and `code: "route_not_declared"`. A healthy build has none; `GET /api/iam/engine/stats` lists any it finds.

### Calls that need a second service

Most requests are held to one service action, the one of the service that owns the feature. The calls below drive another service as well and are held to both: the caller needs the level on each, and a denial on either one refuses the call.

| Call | First service action | Second service action | Surface |
| --- | --- | --- | --- |
| Run an evaluation suite whose target is an agent | `evaluations.write` | `agents.write` | dashboard and client API |
| Create or change an evaluation target that points at an agent | `evaluations.write` | `agents.write` | dashboard |
| Run a red-team scan of an agent campaign | `redteam.write` | `agents.write` | dashboard and client API |
| Create or change a red-team campaign that targets an agent | `redteam.write` | `agents.write` | dashboard |

`agents.write` is the level of chatting with an agent in Studio and of invoking it through the client API. A test drives the agent the same way, with its tools, its knowledge and its guardrails, so it asks for the same level whichever version it runs: the published one, a pinned version or the draft. A saved target or campaign asks for it too. A scheduled scan runs the agent later, unattended, which is why saving the campaign asks for the same level.

The answer is decided like any other request, so custom policies, project limits and, for an API token, the owner's level capped by the token's scope all apply. A scoped token needs `agents` in its scope at `write` or above; without it the token cannot run an agent test, whatever its owner holds. A refusal is a `403` that names `service: "agents"` and `required: "write"` and carries a decision id (see [Decision ids](#decision-ids)); it comes before any run is created. In the Console the run and save controls are switched off for someone without the level, with the hint *Running an agent test needs Write access to Agents*.

Not affected: viewing targets, campaigns, runs and results; deleting them; editing suites, datasets and custom probes; and tests of a model, a Knowledge Engine module or an external endpoint. Those need Evaluations or Red Team only. See [Who can run an agent test](/guide/evaluation-and-analysis#who-can-run-an-agent-test).

## The settings you maintain

| Setting | Where you change it | What it does |
|---|---|---|
| Workspace role | **IAM center → Principals**, a person's **Change role** (owner, admin, project admin, user) | Sets the default level of every service. |
| Own service permissions | **IAM center → Principals**, a person's **Edit access** | Replaces the role default for that service. It may lower the default as well as raise it. |
| Group grants | **IAM center → Principals → Groups**, a group's workspace role and service permissions | Raises the level of every member of the group. A group can only raise. |
| Project member permissions | **Settings → Projects**, a project's **Members**, **Project service permissions** | Caps what a member can do inside that project. It can only lower. See [Project permissions](#project-permissions). |
| API token scope | **API Tokens** (your own tokens), or **IAM center → Principals → API tokens** (other people's, for owners and admins) | Caps what the token can do. See [API tokens](#api-tokens). |

### Levels

| Level | Meaning |
|---|---|
| `none` | No access. |
| `read` | List and view (`GET`). |
| `write` | Create, change, delete and run (`POST`, `PUT`, `PATCH`, `DELETE`). |
| `admin` | Manage. On an administration service every change needs `admin`. |

| Role | Normal services | Administration services |
|---|---|---|
| `owner` | `admin` | `admin` |
| `admin` | `admin` | `admin` |
| `project_admin`, `user` | `write` (`read` on `flows`) | `none` |

`flows` is the one ordinary service whose member default is `read`: members can see flows, run summaries and the node catalog, but building, running and reviewing run details needs `write`, and publishing, deleting or importing from Studio needs `admin`. Grant `write` or `admin` to a person, a group, a project, or through a policy.

The administration services are `automations`, `members`, `providers`, `config`, `license`, `audit`, `gpu-fleet` (Device Center; the id it had before the rename), `sandbox`, `cluster`, `sso`, `ldap`, `webhooks`, `portals`, `resources` and `iam`. A person gets one of them only through an explicit service permission or a group grant. (Project admins get no extra access to them: to let a project admin manage, say, webhooks, grant that person or their group the service.)

### How the settings combine

```text
workspace level = highest of ( own level, the grant of each of the person's groups )
effective level = lowest  of ( workspace level,
                               token scope        - API tokens only,
                               project level      - members who are not owners or admins )
```

- **People.** The workspace level is the highest of the person's own level and each group's grant. In a project, the project level can only lower it.
- **API tokens.** A token starts from its owner's workspace level, **including the owner's group grants**, is capped by its scope, and is then limited by the project level of its project (a token without a project runs in the workspace's default project).
- **Never limited by a project.** Owners, admins, and members who are admin through a group.

## Project permissions

A project member (a person assigned to the project, or a group assigned to it) can carry a level per service. On the **Project service permissions** screen each service shows the workspace level, the level for this project and the result:

| Choice | Effect in this project |
|---|---|
| **Inherit** | Nothing is set for the service. The workspace level applies. |
| **No access** | The member cannot use the service here. |
| **Read**, **Write**, **Admin** | The member is capped at that level here. |

A project level never raises access: the lower of the workspace level and the project level applies. Inherit and No access are different things; Inherit is the default and means "no opinion".

When a person reaches a project several ways (their own assignment and the assignments of their groups), the highest level any of them names for a service wins, so a group assignment with **Read** lifts a personal **No access**.

### What changed for older assignments

Earlier releases stored these levels and showed them in the member screens, but no gate read them, and the screen displayed every service nobody had set as "None". Applying every stored `none` literally on the first request would cut people off from services nobody meant to restrict. So:

- The first time the engine decides a request in a workspace, it records that moment once (the *activation instant*, a small `iam_meta` document).
- An explicit **No access** in an assignment that was last saved **before** the activation instant is read as **Inherit**.
- **Read**, **Write** and **Admin** entries always apply.
- Assignments saved **after** the activation instant apply in full, including **No access**: the screen saves it deliberately now.

::: warning One edge case
The rule looks at when the assignment was last saved, and any save counts, also an unrelated one such as changing the member's project role. After that save an old **No access** in the same assignment starts to apply. Review old assignments after the upgrade: set the services you really want blocked to **No access** and the rest to **Inherit**. The [preflight report](/guide/upgrading-to-the-policy-engine#run-the-preflight-report) lists them under "Deferred".
:::

## API tokens

An API token acts as its owner, with three refinements:

- It takes the owner's **group grants** too. (Until this release a token saw only its owner's own workspace level.)
- Its **scope** is a cap: a service that is not in a scoped token's scope resolves to `none`; `{}` is a scope that allows nothing; no scope means the token inherits the owner unchanged. A scope can only narrow, never widen.
- It runs in its **project**, so the owner's project permissions in that project limit it. A token without a project runs in the workspace's default project.
- It never reaches beyond its project: a question that is about the workspace itself, outside any project (for example, whether a tenant-wide webhook endpoint is in reach), is always answered "no" for a token, whoever owns it.
- Some connectors use [each person's own account](/guide/oauth-apps#each-person-s-own-account). When a token calls one of them, the call uses the **owner's own connected account**. Anyone who can use the token therefore acts with that account. Keep such tokens with their owner, or use [acting for a user](#acting-for-a-user-verified-identity) so that each call uses the account of the person it is made for.

Expiry rules and IP allowlists are part of [Authentication](/guide/authentication#expiry-and-the-tenant-token-policy). The tenant-wide metrics export (`GET /api/metrics`) refuses a token that carries a service scope, because a per-service cap cannot be honoured on an export that spans every module: use an unscoped token for the scraper.

### GPU pool endpoints

A Device Center pool's OpenAI-compatible endpoint (`/api/internal/gpu-pool/<pool>/v1/…`) is offered to one project: the project the pool is published to in the Model Hub. On top of the rules above, the endpoint admits only:

- a token that runs in that project;
- the token of the pool's own Model Hub provider (the one the Model Hub calls the pool with), whatever project that token runs in.

It refuses every other token, including tokens of the same workspace that have Model Hub access:

| Answer | `code` | Meaning | What to do |
| --- | --- | --- | --- |
| 403 | `pool_project_mismatch` | The token runs in another project. The message names the token's own project, not the pool's. | Call the pool with a token of the project it is published in. To offer it to another project, unpublish it and publish it there. |
| 403 | `pool_not_published` | The pool is not published to the Model Hub, so it accepts no token. | Publish it into a project (Device Center → the pool → **Publish to Model Hub**), then use a token of that project. |
| 403 | `pool_unpublishing` | The pool is being unpublished. Until that finishes it accepts no token, its provider's included. | Wait for the unpublish to finish. If the pool is still needed, publish it again. |
| 503 | `pool_access_unverified` | The decision could not be made (a read it needs failed). Nothing reached the model. | Retry. |

Every refusal is a JSON body `{ error, code, projectId }`, where `projectId` is the project the token runs in. Refusals appear in the audit log as denied calls. A refused call is not counted as traffic of the pool.

- **A pool published before publications were bound to a project** is offered in the project its Model Hub rows live in, until its next publication binds it.
- **Changes apply on the next call:** publishing, unpublishing, re-authorizing the pool, and editing its provider's credential. A token that the pool's provider no longer presents, such as one kept after a re-authorization or after an unpublish, follows the rule above like any other token.

## Acting for a user (verified identity)

An application that signs its own users in can let them use the console API **as themselves** instead of as the application. The application keeps calling with its API token and adds a signed statement about the person the call is for. The console checks the statement, finds the person's account and runs the call as that person: their access, their limits and their name in the logs. The token stays the actor, and its scope and project still cap the person.

```text
 application backend                         console
 ───────────────────                         ───────
 Authorization: Bearer <app token>      →    1. the token is authenticated as always
 X-Cognipeer-User-Token: <signed jwt>   →    2. the statement is verified (issuer, audience, signature, expiry)
                                             3. the person is found (or created)
                                             4. the call runs as the person, capped by the token's scope and project
```

Without the header nothing changes: the token acts as its owner. **With the header the owner is never the fallback:** if the statement is not accepted the call is refused, so an application that forgot to configure something fails loudly instead of acting with the wrong access.

### Setting it up

Open the token in **Settings → IAM center → Principals → API tokens** (or the API Tokens page) and use the **Acting for users** section, or call the [API](#api). Only owners and admins can set it up, and the usual "never upward" rule applies: an admin cannot set it up on the owner's token. It is an access-rule change, so it is written to the audit trail with what it was and what it became (never a key or a secret).

| Setting | Meaning |
|---|---|
| **Issuer** | The `iss` the statement must carry, compared exactly. |
| **Audience** | The `aud` it must name (one or several). |
| **Algorithms** | `HS256`, `RS256` or `ES256`, pinned: a statement signed with anything else is refused, and `none` is never accepted. The key material must belong to the pinned algorithms. |
| **Keys** | `HS256`: one or more shared secrets of at least 32 characters, each with a key id (`kid`) so you can rotate. `RS256` / `ES256`: a key set URL (JWKS, https only; fetched through the outbound network guard, at most 256 KB, cached for ten minutes and read again at most every 30 seconds when a statement names an unknown `kid`) and/or a PEM public key or certificate. A private key is refused. Shared secrets are sealed at rest and never shown again. |
| **Longest token age / clock skew** | Optional. With a maximum age, a statement issued for longer than that (or issued longer ago than that) is refused. Skew defaults to 60 seconds. |
| **Find the person** | By **identity** (issuer + subject) and/or by **verified email address**. |
| **When nobody matches** | `none` refuses; `external` creates an [external account](#external-accounts); `person` creates an ordinary person managed by the identity provider (no password). |
| **Group map** | Optional: identity provider group → console group. See [Groups](#groups-that-follow-the-statement). |
| **Allow administrators** | Off by default. |

### The statement

A compact JWT (`Authorization`-style `Bearer ` in front of it is accepted). It is reused across calls until it expires, so it is **not** single-use here; keep its lifetime short and set a maximum age.

| Claim | Meaning |
|---|---|
| `iss`, `aud`, `sub`, `iat`, `exp` | Required. `sub` identifies the person at the issuer. |
| `email`, `email_verified` | The address, and whether the issuer vouches for it (a boolean). Only a verified address can match or create a person. |
| `name` | Display name. |
| `groups` | Strings only (at most 100). |
| `ctx` | Optional context of the application (at most 4 KB). It is signed but is data the console does not vouch for. |

### Finding the person

1. **By identity**: the account that holds this issuer's subject.
2. **By verified email**, members only: an account with that address, when the issuer says the address is verified. With "by identity" also enabled this **links** the account to the subject, so the next call needs no address and the address cannot be taken over later: an account already linked to *another* subject of the issuer is a conflict (`409`-style refusal, code `conflict`). An external account is never found by address, and a service account is not a person an issuer can vouch for.
3. **Nobody**: create one as configured, or refuse.

A member's own profile (name, email) is never rewritten from a statement; an external account's profile follows the statement. A disabled account is refused. Creating a person account counts toward the workspace's user limit (`seat_limit`). An external account does not count there: where the licence limits the people who use portals, it takes one of those places instead (`seat_limit` too, when none is left). Finding an account by identity scans the workspace's accounts (there is no index), so each node remembers which account an identity resolved to (the account itself is read again on every call) and, for 30 seconds, that nobody holds an identity: an account made for the person elsewhere is recognized within that time.

### External accounts

An account of kind **external** is a person of a host application. It cannot sign in to the dashboard, cannot own API tokens, always has the User role, is never added to a project itself, is left out of member lists and pickers, and is found only by its identity. The IAM center lists these accounts with an **External** badge and a counter; their memberships come only from the group map, so **what an external person can open comes from the delegated groups they are in**: give those groups access to the project the token is bound to (see [The project](#what-the-person-gets)). An external person who is in no such group is refused with `project_not_accessible`.

### What the person gets

- **Access.** The engine decides with the person as principal: their role, own permissions, groups and project levels, then the **token's scope** and **project** as caps. A custom policy about the person (including one written through the visual editor, which also matches the tokens that act as them) applies. A policy about the *token's owner* (typically a service account) does not apply to the people the token acts for; a policy about the *token itself* still does.
- **Limits.** Usage limits and quotas for a person count the person, not the application and not their colleagues. Limits on the token are shared by everyone it acts for.
- **The project.** The call runs in the project the token is bound to, and the person must be able to open that project themselves, exactly as they would in the dashboard: a project they are a member of, a project one of their groups is assigned to (for an external person, a delegated group an administrator assigned to it), or any project for a person whose own role is administrator (an administrator only through a group needs access to the project like anybody else). Otherwise the call is refused with `403` and `project_not_accessible`; the person is never moved to another project they can open. The refusal does not undo what the statement already did: an account that was created or linked stays, with the groups the claim names, so assigning the project to one of those groups lets the next call in. The check is made on every call, so taking a membership or a group's project away applies at once on this node (other nodes within about 15 seconds). A call without the header is decided as before.
- **Owners and administrators.** The workspace owner can never be acted for. An administrator (also one through a group that grants the role) can be acted for only when **Allow administrators** is on. The rule is applied before anything is written for the account: a refused owner or administrator is not linked to the statement's subject, and their groups are left alone.
- **Logs and traces.** Usage rows, request logs, runs and traces record the **person as the subject** (`userId`) and the **application token as the actor** (`apiTokenId`). Records that have a metadata field also keep `via: { kind: "delegated", issuer }` (audit rows, RAG query logs, agent runs and trace tags `via` / `viaIssuer`). The runtime context of an agent run carries `userId` = the person and `tokenId` = the application token. The person's drawer in the IAM center has an **Activity** section: usage by service (with the tokens it came through) and the audit rows they are the subject of.
- **Connected accounts.** A connector that uses [each person's own account](/guide/oauth-apps#each-person-s-own-account) uses the person's own account, never the account of the token's owner. If the person has not connected one, the call fails and its message tells them where to connect.

### Refusals

Every refusal carries a **decision id** (body, `X-Decision-Id` header, audit row), in the JSON, OpenAI and Anthropic dialects (`error.code`, `error.decision_id`).

| Status | `code` | Meaning |
|---|---|---|
| 401 | `delegation_not_enabled` | The header was sent but the token is not set up (or it is switched off). |
| 401 | `invalid_assertion` | Malformed, wrong algorithm, bad signature, wrong issuer or audience, missing or odd claims, several headers, an empty header. |
| 401 | `expired` | Past `exp` (plus skew), or older than the maximum age. |
| 401 | `untrusted_key` | No trusted key could verify it: none configured for the algorithm, an unknown `kid`, an unreadable key, a key set that could not be fetched. |
| 401 | `unknown_principal` | Nobody matches and the token does not create accounts (or a person needs a verified address). |
| 401 | `disabled` | The person's account is disabled. |
| 401 | `seat_limit` | Creating the account would exceed the licence limit on people: the workspace's user limit for a person account, the portal places for an external one. |
| 401 | `conflict` | The address belongs to an account linked to another identity of the issuer, or to an existing account when a person would be created. |
| 403 | `delegation_refused` | The person is the workspace owner, or an administrator and **Allow administrators** is off. |
| 403 | `project_not_accessible` | The person cannot open the project the token is bound to: no membership of their own or of a group they are in (an external person needs a delegated group that was given the project). |
| 503 | `delegation_unavailable` | The stores could not answer. Retry; never treated as allowed. |

The audit row of a refused call is attributed to the application token alone (never to the account the token belongs to) and carries `metadata.code: "delegation_refused"` with the typed reason (`project_not_accessible` included) in `metadata.reasons`.

An endpoint that authenticates on its own and does not act for users refuses a request that carries the header with `400` and `code: "user_token_not_supported"`, rather than answer as the token's owner.

### Groups that follow the statement

With a **group map**, the person's memberships follow the statement's `groups` claim, but only in groups **created for that issuer**: they are created the first time somebody arrives with the claim, are marked as managed by a directory (their members cannot be edited by hand) and carry no grants. A local group, or a group of an LDAP or SSO directory, is never filled or emptied from a statement, whatever its name. A group that has been given a workspace role or service permissions is not filled either: an application must not hand out what a group grants. Leaving the claim (or removing the mapping) removes the membership. Every change is written to the audit trail with the issuer as the actor. Attach policies, limits and project access to these groups like to any other group: an external person can open a project only through such a group.

### Recommendations

- For SDKs that can only set an API key, send both values in it as `<api token>~<user token>` - see [the combined credential](/guide/authentication#one-header-the-combined-credential).
- Send the statement from your application's **backend**, together with the application token, and never from a browser: the token is a secret, and `X-Cognipeer-User-Token` is deliberately not among the headers a browser is allowed to send across origins.
- Prefer `RS256` or `ES256` with a key set over a shared secret: the console then holds no secret that can mint statements.
- Give the token a **scope** (the screen warns when it has none): the people it acts for are then capped by it. Bind it to a **project**, and give the people (or their delegated groups) access to that project: a person who cannot open it is refused.
- Set a **maximum token age** and keep statements short-lived.
- Leave **Allow administrators** off.
- Remember that matching by verified email trusts the issuer's `email_verified`. Turn it off if the issuer does not verify addresses.

## Seats and user types

A licence can limit the people of a workspace in two separate counts, because two kinds of people use the product.

| | Console seat | Portal seat |
|---|---|---|
| **Who takes it** | Members who can sign in to the dashboard: the owner, administrators, project administrators and users. An invitation that has not been accepted yet counts. | People who only use portals: accounts with the **Portal user** role, and **external** accounts (people of an application that embeds a portal or calls the API for them). |
| **At the limit** | **Refused.** The next invitation or account fails with `seat_limit`. | **Allowed and reported**, up to a ceiling the licence may set (below). |

| Account | Takes | Signs in to the dashboard |
|---|---|---|
| **Member** (owner, administrator, project administrator, user) | a console seat | yes |
| **Portal user** (invited, or signed up for a portal) | a portal seat | yes, to its portals |
| **External** (a person of a host application) | a portal seat | no |
| **Service account** (owns API tokens for a bot or an integration) | no seat | no |

(An external account has the User role, like a member, but its seat is decided by its **kind**: external accounts take portal seats, not console ones.)

A disabled account takes no seat, and neither does an external account that was disabled for inactivity (see [below](#inactive-external-people)). A seat is taken when an account is invited or created, or, for an external person, the first time they arrive; it is freed when the account is disabled and taken again when it is enabled. Enabling an account is refused when its kind of seat is full.

### The soft portal limit and its ceiling

Portal seats are **soft**: the people past the limit are still admitted, and the position is shown in **Settings → Usage** (portal seats in use, how many are invited and how many come from applications, and the applications by issuer). Three positions exist:

- **Within the limit.** Nothing is shown.
- **Over the limit.** A notice says by how many; people are still admitted.
- **At the ceiling.** When your licence sets a ceiling, the portal seats stop there: new people are refused (`seat_limit` on the API, and a plain "this chat cannot take new people right now, ask the administrator of the application" in an embedded portal), and people who already have an account carry on. A ceiling below the limit is read as the limit. The ceiling holds when several people arrive at the same moment: the seat check and the account that takes the seat are one step for the whole workspace, so with one seat left exactly one of them is admitted and the others are refused (a caller that cannot get in within a few seconds is told to try again, never let in unchecked).

**When your licence sets no ceiling, nothing is refused for portal seats**, however many people come. The two numbers are the licence's: ask whoever manages it to change them.

The workspace's own user limit (`maxUsers`) counts members only. An external account is never counted there.

### Inactive external people

An external person is not a teammate, and a seat should not be held for someone who stopped coming. The rules are fixed:

- An external account that has not been seen for **90 days** (it counts from its creation when it was never seen) is **disabled by the system**, which frees its seat. Nothing is deleted: the account, its link to the application's identity and its conversations stay. "Seen" is a sign-in through the application, noted at most once an hour; the check runs every few hours.
- When the person **comes back** through the application, the account is enabled again, if a portal seat is available (up to the ceiling, when there is one; otherwise they are refused like any new person). An account that **an administrator disabled stays disabled**: only the system's own inactivity rule is undone by a sign-in. That includes an account the system had already disabled for inactivity: when an administrator disables it, the disable becomes theirs (it is recorded in the audit log, with what it replaced) and the person's next sign-in no longer brings it back.
- An external account that has been **disabled for a year** loses what names the person: the name becomes "Removed person" and the email address is cleared. The identity link and the conversations stay, so a person who returns later finds their history, with a profile the application's next statement fills in again.

These rules touch external accounts only. Members, portal users and service accounts are never disabled this way.

### One account per issuer and subject

An external account is found by the **issuer** and the **subject** (`sub`) the application signs, and by nothing else: the same subject of two different issuers is two accounts, and an email address is never used to find an external account, so one issuer cannot take over another's people by claiming an address. Changing the issuer of an application therefore creates new accounts for the same people (and takes new seats): add the new issuer to a new portal or token rather than renaming the old one.

### Self-hosted installations

On a self-hosted installation seats are not measured and nothing is refused for them, the 90-day rule does not run (accounts are disabled by hand), and external accounts are not counted against the licence's user limit. The hosted service enforces all of the above.

## Use an agent from your own interface

An agent of the workspace can be used from an interface you build, a web application, a mobile application or an internal tool. The choice is about **who is told apart**.

| You want | Use | The person |
|---|---|---|
| **Your own screens** that call agents for your signed-in people (**recommended**) | Your **backend** calls the client API with an API token and the person's signed statement in `X-Cognipeer-User-Token` ([acting for a user](#acting-for-a-user-verified-identity)). | Becomes an **external** account the first time they arrive, takes a **portal seat**, and has their own usage, limits and history. |
| **The chat the platform already built**, inside your page | An embedded [portal](#portals): your server signs a token, the page shows the portal's chat. | The same external account and seat. |
| **Automation** that is not about a person (a nightly job, a back-office tool) | The API token alone, as a [service account](#api-tokens). | Nobody: calls are made as the token's owner, so usage and logs name the application, no per-person limit applies and no seat is taken. |

Setting up the recommended path:

1. Create an **API token** for the application, give it a **scope** and a **project**, and set up **Acting for users** on it: your issuer, the audience, the key, and **When nobody matches → An external account**. Add a group map if people should be grouped.
2. Turn on **Require a user token** on that token (`requireUserToken`), so a call without a verified person is refused with `user_token_required` and a leaked token alone cannot be used.
3. Give the people access: the project the token is bound to must be open to a delegated group. An external person holds the **User** role, so the token's **scope** and project are what cap them; keep the scope as narrow as the application needs. (The opposite case, an application whose people must use **portals only** and never the API, is a **deny policy** for their delegated group in every channel but the portal, written in **Settings → IAM center → Policies**: `forbid (principal in Group::"<the group's id>", action, resource) when { context has channel && context.channel != "portal" };`. Do not use it for the group of an application that calls the API for its people: a deny always wins.)
4. Call the API from your server, for every request, with `Authorization: Bearer <api token>` and `X-Cognipeer-User-Token: <signed statement>` (or the [combined credential](/guide/authentication#one-header-the-combined-credential)).

Do not call the API from a browser on another site, and do not call a portal's own runtime API from there either: the portal API does not answer cross-origin requests, it refuses state-changing requests from a foreign origin, and an embedded session is tied to the sites you listed. Put your backend between your page and the platform, or show the portal embedded.

## The IAM center

**Settings → IAM center** gathers the tools. Viewing needs `read` on the `iam` service and changing needs `admin`; owners and admins have both.

| Tab | What it is for |
|---|---|
| **Overview** | Engine status, policy counts and the latest denials, and anything that needs attention: custom statements that could not be applied, routes without a declaration, times authorization was unavailable. |
| **Policies** | The built-in and custom policies: create, edit, enable, disable, preview. |
| **Principals** | Every person and API token with their effective level per service and where each level comes from (role, direct grant, group, token scope, project limit, policy). A person's drawer also shows their recent **Activity**; people of host applications carry an **External** badge. |
| **Access check** | "Can this person or token do this, and which rule decides?" and the lookup of a decision id. |
| **Audit** | Denials and policy changes, with CSV export. |
| **Limits** | Usage and spending limits for groups, projects and agent runs. |
| **Settings** | The workspace's API token rules: a maximum lifetime and whether an expiry is required. |

## Built-in policies

Twenty-two policies ship with the engine. They are the same in every workspace, cannot be edited or removed, and are listed under **Built-in** on the **Policies** tab of the IAM center.

| Policy | What it does |
|---|---|
| `managed:rbac:user-read`, `user-write`, `user-admin` | A signed-in person may read, write or administer a service when their effective level reaches it. A change on an administration service needs `admin`. |
| `managed:rbac:token-read`, `token-write`, `token-admin` | The same for an API token, from its owner's level and the token's scope. |
| `managed:boundary:token-cap-read`, `-write`, `-admin` | A scoped token is denied what its scope does not name. No custom allow can exceed it. |
| `managed:boundary:project-read`, `-write`, `-admin` | A service that the active project limits is denied above the project level. No custom allow can exceed it. |
| `managed:portal:use`, `managed:portal:agent` | A person on a portal's access list (or in a group on it, or anyone when the portal is open to the workspace) may open the portal and run its agents. See [Portals](#portals). |
| `managed:portal:use-boundary`, `managed:portal:agent-boundary` | Nobody else may, whatever their role or any allow rule says. Custom deny rules still apply on top. The exceptions are a workspace owner or admin in a marked [test session](#test-sessions-and-view-as) and, for a portal that takes every verified embedded person, someone who arrived through its embed. |
| `managed:portal:network-boundary`, `managed:portal:agent-network-boundary` | A portal that lists the [networks](#network-restriction) it may be used from is refused to every address outside them (opening it, running its agents, answering its approvals). Portals that list none are not affected. |
| `managed:portal:test-use`, `managed:portal:test-agent` | A workspace owner or admin may open a portal and run its agents in a marked [test session](#test-sessions-and-view-as) although the access list does not name them. |
| `managed:agent:approve`, `managed:agent:approve-token` | A person (or a token, on behalf of its owner) may approve a tool call of an agent session when they started it, or when the agent's *Who can answer* setting accepts them. The generic Write permits leave this one action out, so the rule is what appoints; your own allow rules can appoint more approvers. See [Sessions and approvals](#sessions-and-approvals). |

The simple settings stay the single place to change what people can do; the built-in policies only translate them. Nothing is stored per person or per group in a policy.

## Custom policies

Use a custom policy for what the simple settings cannot say: freeze a service for one group, give a team temporary access, block writes from a network.

- A policy is **enabled** or **disabled**. There is no other state. To see the effect of a rule before it applies, use **Preview impact** in the editor (who would be affected) and the [Access check](#check-access), and save the rule disabled until you are ready.
- **Allow** or **Deny**. A deny always wins. An allow can never go beyond a token's scope or a project's limits.
- Anyone with `admin` on the `iam` service (owners and admins by default) can create and edit policies. **Only owners and admins can make a rule that allows take effect**, because allowing is permission management; a delegated IAM administrator can write denies and can save an allow disabled.
- A rule is built in the guided editor (who, what, where, when) or written as Cedar. Either way it is checked against the engine's schema before it is saved.
- Limits: 500 policies, 50 statements per policy and 500 statements per workspace; 64 KiB per policy and 256 KiB in total.

A guided rule says:

| Part | Choices |
|---|---|
| **Who** | People, groups, API tokens, any person, any token, or everyone. A rule about a person or group also covers the API tokens they own, so a deny cannot be walked around with a token. |
| **What** | Read, Write or Admin on every service, or specific service actions such as `models.write`. |
| **Where** | Services, projects, and specific portals or agents (see [Portals](#portals)). |
| **When** | A start and end time, IP ranges, channels (`dashboard` for a signed-in session, `api` for a token, `portal` for a person using a portal). |

**Levels add up in an allow rule.** Admin includes Write and Read, and Write includes Read, the same way a person's effective level is read. Choosing **Admin** on a service therefore lets the people it names read, change and administer it; the editor shows the included levels as part of the choice, and the rule that is saved lists all of them. A **deny** rule is different: it blocks exactly the levels it names, so denying Write does not block Read and denying Admin does not block Write. A rule written as **Cedar text** is taken literally, exactly what the statement names: Cedar treats `webhooks.read`, `webhooks.write` and `webhooks.admin` as three separate actions, so a permit that names only `webhooks.admin` would let somebody administer a service and still not read it. The editor warns about a permit like that and says which levels to add.

The conditions of one rule must all hold for it to apply. The editor warns about rules that cannot do what they say: a deny rule on an action nothing in the product asks (`models.admin` when no route needs it; an allow rule's Admin is covered by the Write and Read it includes), a rule about a single resource other than a portal, an agent or a Files bucket (the gates decide on services; a deny of that kind is refused), an allow rule about portals (a portal is opened by its access list alone, see [Portals](#portals)), and IP rules while `TRUSTED_PROXIES` is not set (see [below](#client-address-and-trusted-proxies)).

A deny rule that cannot be evaluated for a request (a condition that reads something the request does not have) counts as a **deny** for that request. The decision names the rule and the problem, so a rule written to block something can never stop blocking it silently. The same holds for a broad rule: one that cannot be evaluated for *every* request it matches refuses all of them, the workspace owner's access to the IAM center excepted - so the owner can always open **Policies**, find the rule the decision names and fix or disable it. (A rule that cannot even be loaded, for example after an engine upgrade, is skipped instead, and the engine reports itself as `degraded`.)

## Sessions and approvals

An agent session belongs to the person who started it (for API traffic, the owner of the token). Three actions of an agent decide what somebody **else** may do with it. They are checked by the agent routes of the dashboard and the API, after the route's own service check, in the `dashboard` and `api` channels:

| Action | Asked when | Level |
|---|---|---|
| `agent.approve` | Somebody answers a pending **tool approval** (allow, deny, edited arguments, remember for the session); or ends one as a side effect (cancelling a paused run, a new message to an agent that cancels pending requests). Also asked by portals, in the `portal` channel. | Write |
| `agent.session_view_others` | Somebody reads a session another person started: its transcript, events, files, runs. | Read |
| `agent.session_manage_others` | Somebody changes a session another person started: continues it, raises its budget, uploads or deletes its files, deletes it. Continuing it (a message, a run, an answer to its question) also asks `agent.session_view_others`. | Write |

The person who started a session needs only the route's service check. Sessions started by something that is not a person (`a2a-public`, triggers, evaluations, red-team runs) belong to nobody in particular: they count as someone else's.

- **`agent.approve`** is **appointed**. The built-in `managed:agent:*` policies appoint the session's owner and whoever the agent's *Who can answer* setting accepts (see [Agent approvals](/guide/agent-approvals)); the generic Write permission does not grant it, so a workspace writer cannot approve somebody else's tool call unless the setting accepts them. A custom **allow** rule appoints more approvers (a compliance group, say) and a custom **deny** rule narrows; the token's scope and the project's limits apply to both. Answering a **question** is not an approval: the session's owner always may, anybody else needs `agent.session_manage_others` and `agent.session_view_others`.
- **`agent.session_view_others`** and **`agent.session_manage_others`** sit in the Read and Write levels, so by default every holder of `agents` Read or Write has them. To restrict them, write an ordinary deny rule in **Policies**: choose the action, and who it applies to (for example a group of contractors). The person who started a session is never asked.
- The default follows the **`agents`** service, on every path to a session. A role that holds Tracing or Files but has no `agents` level does not reach other people's agent sessions through those screens either: the tracing threads of an agent are left out of its lists and refused with `403` when asked for by id, and so are the session files in the Document Store. Earlier releases did not look at who started a session on those paths at all, so a Tracing-only or Files-only reader loses that reach. To keep it, give the role `agents` Read, or write an **allow** rule for `agent.session_view_others`; nothing in the Tracing and Files screens themselves changes for ids that are not agent sessions.

Every path to a session's content asks the same question: the session routes themselves, the files a session holds (also through the Document Store and the client Files API), its events, its runs (polling and cancelling), a tracing thread and the continuation of a session by its id in the Responses and chat completions routes - whichever service (`agents` or `models`) lets the token in. A **list** shows everybody's sessions or, when the rule stops the caller, only their own; the database applies this before the page is cut, so another person's sessions never push the caller's own off it. The scope is a list of the agents whose other-people's sessions the caller may view: the sessions of an agent that was deleted (they stay when the agent goes) are therefore only ever shown to the person who started them, as soon as any rule restricts the caller. The lists that are cut by the tracing and Files stores (tracing threads and sessions, the objects of a bucket) are read on until the caller's page is full; for a restricted caller the tracing lists answer `hasMore` and `nextSkip` (where the next page starts) instead of `total`, which cannot be known without reading everything. Rows of the Sessions table carry who started them. If the engine cannot decide - or the store cannot say who started a session - the answer is `503 authorization_unavailable` with `Retry-After` (never a `403`, never an allow), lists included. A session event stream is checked when it opens and again every minute while it stays open (the person's standing in the project, a revoked token, a rule written since); when the answer is no the stream ends with an `error` event and the client, resuming with `Last-Event-ID`, is answered at the door.

A session started through **A2A** is still only visible to the caller that started it (the stricter rule that existed before). On the public A2A route, where every caller is the same anonymous identity, a task and its session are bound to the caller that created them by a random caller nonce that is part of the ids it is handed (`run_<runId>.<nonce>`, `<sessionId>.<nonce>`); a task id or `contextId` without the right nonce is answered like an unknown one, and a public conversation that has no nonce can no longer be reached from the public route; the EE sandbox routes address a machine by its id and do not ask the session question yet.

The Access check asks these actions about an agent, with the session's owner and, for `agent.approve`, the agent's setting as inputs.

### Where an agent keeps its files

Naming the bucket in an agent's **Files** settings (`attachments.bucketKey`) is a Files decision about **that bucket**: the person needs `file-bucket.update` on it (by default, Write on *Files*), and the bucket picker lists only the buckets they may look at (`file-bucket.get`, by default Read on *Files*), marking the ones they cannot name. Write a deny rule on one bucket to keep it out of agents' settings or out of the picker. Re-saving the bucket already stored asks nothing. The decisions are recorded in the denials feed like any other.

## Portals

A portal (an Enterprise feature) lets chosen people and groups use chosen agents from a page of their own. The engine decides three things about it, in the `portal` channel:

| Action | Asked when | Level |
|---|---|---|
| `portal.use` | A person opens the portal, on every request they make to it. | Read |
| `agent.invoke` | A person sends a message to one of the portal's agents. | Write |
| `agent.approve` | A person answers a pending approval or question of a session started through the portal. | Write |

**The access list is the portal's built-in policy.** It lives on the portal (**Portals → the portal → Access**: everyone in the workspace, or selected people and groups), and the built-in `managed:portal:*` policies read it, so editing the list never touches a policy and nothing is stored per portal. A change to the list applies on the next request. Opening a portal is allowed **only** by the list: a workspace role, a service permission or an allow rule cannot open a portal the list does not name, and the workspace owner is no exception. API tokens never open portals.

**Custom deny rules still apply on top.** Use one to block a person or group that is on the list, to freeze a portal, or to stop one agent from running in portals:

```json
{
  "effect": "forbid",
  "principals": { "groups": ["6b1f0c52-2f0a-4c1e-9c61-3f0d8a1b7e11"] },
  "actions": ["portal.use"],
  "resources": { "resources": [{ "type": "portal", "id": "<portal id>" }] },
  "conditions": { "channels": ["portal"] }
}
```

- `Read` in the `portal` channel covers opening portals and `Write` covers running their agents and answering their requests, so a rule such as "contractors: deny Write everywhere" also stops them from sending messages in a portal while they can still open it.
- A rule that names a portal also covers the agents run through it (an agent run through a portal is *in* that portal).
- An allow rule never adds anyone to a portal; the editor says so when you write one.
- These rules are accepted only on an installation that has portals. Without them there is nothing to apply a rule to, and a deny about portals is refused like any rule that cannot match a request.

### Network restriction

A portal can list the networks it may be used from (**Portals → the portal → Access → Network restriction**: any network, or only the IP ranges you list). The check is made on the address the console sees for the request, so it covers people using the embedded chat and administrators trying the portal as well. A request whose address cannot be read is refused when a list is set, and an empty list is not accepted (it would lock everybody out). The address is the one described under [Client address and TRUSTED_PROXIES](#client-address-and-trusted-proxies): without `TRUSTED_PROXIES` behind a proxy every caller looks like the proxy, so set it before you rely on this.

A portal lists at most 32 ranges (IPv4 or IPv6, a single address or a CIDR); combine neighbouring ranges into larger ones when you need more. The form can check your own address against the list before you save. The Access check reads the same list: give it `context.ip` and it says whether the address is let in, and which built-in rule refused it.

### Test sessions and view as

A workspace owner or admin can **open a portal as a test** without being on its access list. The portal marks the session (`context.test`), the built-in rules honour the mark for those two roles only (a member who sends it gains nothing), the session is left out of the portal's statistics and each use is written to the audit log (event `portal.test_session`, at most once a minute per person and portal). The network restriction still applies, so a test shows what people would meet.

**View as** answers, without running anything, what a person or a group would meet at a portal: whether they can open it and which of its agents they could run, optionally from a given address or as someone who arrived through the embed. A group is checked as a plain member of it. The Access check accepts a group for `portal.use`, `agent.invoke` and `agent.approve` in the `portal` channel for the same purpose.

### People who arrive through an embed

A portal can be embedded in another application, which tells the portal who the person is with a signed token. The access list decides by default (`access.embedded: access_list`); a portal can instead take every person its token check verified (`any_verified`). The portal marks such requests (`context.embedded`) and only the portal runtime can set the mark. The network restriction applies to both.

The token is checked and the person it names is found by the same two pieces that serve [acting for a user](#acting-for-a-user-verified-identity): the statement is verified like any identity assertion (the pinned algorithm, the issuer, an audience of `cognipeer-portal:<the portal's key>`, a short life, and a `jti` that is accepted **once**, which a portal requires and the API call does not), and the person is found by the same rules as in [Finding the person](#finding-the-person): the identity first, then a verified email address for a member, and `none`, `external` or `person` when nobody matches. Everything said there about **external accounts**, about `trustEmails`, about [seats](#seats-and-user-types) and about [groups that follow the statement](#groups-that-follow-the-statement) holds for a portal's embed as well. A portal has its own mapping, but the groups a group map fills belong to the issuer: two portals (or an API token) that trust the same issuer fill the same groups.

What is specific to a portal: a statement never signs in as a workspace owner, nor as an administrator (by their own role or through a group that grants one), whatever the mapping says, and a refused account is left exactly as it was. The session that follows belongs to that portal and to the page that embedded it. The portal setting `access.embedded` decides whether the person must also be on the access list (`access_list`, the default) or is admitted because the statement was verified (`any_verified`).

**A refusal shows a reference code.** The person sees it on the portal's error page (and in the message of a refused chat message); an administrator pastes it into **Access check → decision id** and sees the action on the portal or agent, the channel, the people and rules that decided and, for a rule that has since been switched off or deleted, which one and what the current policies say about the same request. Like every refusal it is written to the audit log, once per person, action, portal and reason per minute (a client that keeps retrying shares one reference code and one row).

**When the engine cannot decide**, the portal fails closed: the person is told to try again, with a reference code, and the refusal is counted like any other "authorization unavailable" (503). It never falls back to another rule.

**Large lists.** The engine's cost grows with the number of people and groups on a list (about 7 microseconds each). Above 200 entries it evaluates only the requester's part of the list, which gives the same answer. A custom rule written in Cedar that looks at *other* members of `resource.allowedUsers` sees that part, not the whole list.

### Examples

Freeze Model Hub changes for a group:

```bash
curl -X POST https://console.example.com/api/iam/policies \
  -H "Content-Type: application/json" --cookie "token=..." \
  -d '{
    "name": "Freeze Model Hub for contractors",
    "enabled": true,
    "spec": {
      "effect": "forbid",
      "principals": { "groups": ["6b1f0c52-2f0a-4c1e-9c61-3f0d8a1b7e11"] },
      "actions": ["models.write"],
      "resources": { "services": ["models"] }
    }
  }'
```

The editor compiles that to:

```text
forbid (
  principal,
  action == Action::"models.write",
  resource
)
when {
  (
    principal in [Group::"6b1f0c52-2f0a-4c1e-9c61-3f0d8a1b7e11"]
    || (principal is ApiToken && principal.owner in [Group::"6b1f0c52-2f0a-4c1e-9c61-3f0d8a1b7e11"])
  )
  && (["models"].contains(resource.service))
};
```

Read-only access to the audit log for an on-call group during one shift (an allow: an owner or admin has to enable it):

```json
{
  "effect": "permit",
  "principals": { "groups": ["6b1f0c52-2f0a-4c1e-9c61-3f0d8a1b7e11"] },
  "actions": ["audit.read"],
  "resources": { "services": ["audit"] },
  "conditions": { "validFrom": "2026-11-02T08:00:00Z", "validUntil": "2026-11-02T16:00:00Z" }
}
```

No writes from tokens that call from a given network:

```json
{
  "effect": "forbid",
  "principals": { "anyToken": true },
  "actions": ["Write"],
  "resources": { "any": true },
  "conditions": { "ipRanges": ["203.0.113.0/24"], "channels": ["api"] }
}
```

`POST /api/iam/policies/compile` returns the Cedar text and the warnings for a draft without saving it, and `POST /api/iam/policies/preview` evaluates a draft against the workspace's people and tokens (up to 1,000 of them, within 5 seconds and 20,000 evaluations) and reports who would flip.

## Access lists on MCP servers

An MCP server can carry an **access list**: `access` on create and update, `{ "mode": "all" }` or `{ "mode": "selected", "userIds": [...], "groupIds": [...] }` (at most 500 entries). A server without a list is open to everyone who can reach it, so nothing changes for one that never set it. The list is the server's built-in policy: the engine asks the action `mcp-server.use` (Read) for the **person** a call is made for, and the built-in rule admits the people and groups the list names. Custom deny rules on `mcp-server.use` still apply on top, to open servers too.

**The list is a boundary.** A workspace owner or administrator who is not on a server's list cannot use the server either; add them to the list, or open it. Only `mcp-server.use` is asked anywhere: the `mcp-server.call` verb of the catalog has no check behind it, so a rule on it changes nothing.

| Where the list is asked | What a person who is not admitted gets |
|---|---|
| An agent run | The server's tools are not offered to the run. |
| A call with an API token (`/api/client/v1/mcp/...`) | The server answers like an unknown key (`404`). The person is the token's owner, or the person the call acts for. |
| The dashboard playground (`POST /api/mcp/:id/execute`) | `403`, whatever the person's role. |
| A composite server's members | See below. |
| A token's hub catalog (Enterprise) | The server is left out. |

**Playground.** The playground follows the same rule as a call from outside: a person who may not use the server is refused with `403` and `code: "forbidden"` (`service: "mcp"`, `required: "read"`, the usual `decisionId`; the body names no policy), before the call is audited or written to the request log. The refusal is a decision like any other and appears in the Authorization log.

**Composite servers.** A composite republishes the tools of its member servers.

- **Saving** a composite (create, or an edit that sends a new member list) needs use access to every member. A member the person may not use is refused exactly like an id that does not exist: `400` with `Member server "<id>" does not exist, or you may not use it.`, nothing stored. The same text for both cases keeps the answer from telling whether a restricted server exists.
- **Calling** a composite asks the list of the member that runs the tool, for the person behind the call: a signed-in person, the owner of the API token (also when the token came in through the server's custom header), a delegated person (see [Acting for a user](#acting-for-a-user-verified-identity)), or the person an agent run is made for. A person who is not admitted gets `403` for that member's tools (`Member server access refused: …`) and the member is not run; an account that no longer exists is refused too. A refusal is not counted as a failure of the composite.
- **Calls made for no one** (a public endpoint, a connector address with its secret, a system or scheduled caller) are **not** checked against member lists. Who may reach such a composite is decided by its own exposure settings, which need admin-level `mcp` permission to make public, so add only members you are content to expose to everyone who can reach the composite.
- A token's own server limit (`allowedMcpServerIds`) is not applied to the members of a composite it is limited to.
- Rebuilding a composite in the background after a member changes asks nobody: it only refreshes what a person saved.

**Token hub catalog (Enterprise).** The catalog a token reads (`GET /api/client/v1/mcp/hubs/{hubKey}`, `.../servers`, `.../servers/{serverKey}`) lists and describes only the members the token may reach: inside its server limit, and on the list for the person behind the token. Any other member answers as if the hub did not hold it (`404 Server not found in hub`, the same body as an unknown key), paging and search leave no trace of it, and `serverCount` counts the visible members. The public catalog of a hub has no person to ask and is unchanged.

**When access cannot be decided.** A question the engine cannot answer is refused: `503` with `code: "authorization_unavailable"` (see [When authorization is unavailable](#when-authorization-is-unavailable)) when a composite is saved, in the playground and in the hub catalog (list, page and detail). A call on a composite member whose list cannot be checked is refused with an error saying so, and the member is not run. Nothing is answered as allowed, and nothing as "not found", on a guess.

**Agent runs while the engine is unavailable.** When a run is put together and the engine cannot answer, a server with an access list stays out of the run. A server without a list stays in by default, because nobody restricted it; set `AUTHZ_SHARED_RESOURCE_ON_OUTAGE=closed` to leave it out too ([Configuration](/guide/configuration)). The same applies to a shared skill. A run is never started with a restricted resource on a guess.

## Check access

The **Access check** tab answers "can this person or token do this, and which rule decides?". Choose a person or token, an action (a service level) and, if you want, a project, channel, IP address and time. The result says allowed or denied and names the deciding rule: a built-in one (a role, a project limit, a token scope) or one of your policies. It does not change anything, so people who may only view the IAM center can use it.

The **Principals** tab lists every person and token with their effective levels, and the **Authorization log** tab lists denials and policy changes (CSV export included).

### Decision ids

Every refusal carries a **decision id** so that the person who was refused and the person who investigates talk about the same event:

- a `403` from the permission gate has `decisionId` in the body and an `X-Decision-Id` header; OpenAI- and Anthropic-compatible routes put it in `error.decision_id`;
- a refusal to [act for a user](#acting-for-a-user-verified-identity) (401, 403 or 503) carries one too, in the same places;
- paste it into the IAM center (**Access check** → decision id), or call `GET /api/iam/decisions/{decisionId}`: you get the audit row and a ready-to-run access check that reproduces the decision, the policies that decided it by name (with whether each is still in force) and, for a portal refusal, the action, the portal or agent and the channel;
- a decision resolves while its audit row is in the 30-day window the Denials feed looks at.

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

`error` is the human-readable reason, so a client that only shows `body.error` shows the reason. The same refusal in the OpenAI-compatible dialect is `{"error": {"message": ..., "type": "permission_error", "code": "forbidden", "decision_id": ...}}` and in the Anthropic dialect `{"type": "error", "error": {"type": "permission_error", "message": ..., "decision_id": ...}}`.

## When authorization is unavailable

If the engine cannot decide a request (the person's data cannot be read, the engine fails), the request is **refused**, never allowed and never decided by some other rule set:

```http
HTTP/1.1 503 Service Unavailable
Retry-After: 5
X-Decision-Id: 0b6f2c3e-...

{ "error": "Authorization is temporarily unavailable", "code": "authorization_unavailable", "decisionId": "0b6f2c3e-..." }
```

OpenAI-compatible routes answer with `type: "server_error"`, `code: "authorization_unavailable"` and `decision_id`; Anthropic-compatible routes with `type: "api_error"` and `decision_id`. A `503` is not a permission error: clients that retry on `503` (the Console SDK does, and honours `Retry-After`) simply try again. It is counted, logged and written to the audit log (outcome `denied`, `metadata.code: "authorization_unavailable"`, also for `GET`), so it shows up in the Denials feed and resolves through its decision id.

Three safeguards keep that rare:

- **The server will not start without a working engine.** At boot the engine loads Cedar, compiles its schema and the built-in policies and evaluates a few canned decisions. If any step fails the process exits with an explanation instead of serving requests it cannot decide, so a broken installation shows up when you deploy it, not as failing requests.
- **A broken custom statement does not take the workspace down.** A statement that no longer loads is skipped and reported (the engine is `degraded`); the rest of the policy set applies.
- **Readiness reports it.** `GET /api/health/ready` has an `authorization-engine` check: `ok`, `degraded` (requests were refused recently, or statements were skipped) or `down` (the canned decisions fail; the endpoint answers `503`). The public answer carries the status and latency of the check only. The Cedar versions and two facts about the process are in the authorized diagnostics report (**Dependencies** tab), and counters and the policy set of the workspace are in `GET /api/iam/engine/stats`.

### Owner safety

The workspace owner's own signed-in session can always reach the `iam` service, whatever custom policies say and even when the engine is down, so an owner can always repair the policies: sign in as the owner, then disable or delete the rule that locks people out. This is a promise about the owner's *session* only. An API token that belongs to the owner is an ordinary principal, and a policy can restrict it.

## Client address and TRUSTED_PROXIES

Token IP allowlists and the `ip` condition of policies need an address the server can vouch for.

- **`TRUSTED_PROXIES` set** (comma-separated IPs or CIDRs of your reverse proxies or load balancers): the address is the one Fastify resolves through those proxies. The forwarded address counts **only** when the connection comes from a listed proxy, and it is the entry the proxy itself appended; anything a client wrote to its left is ignored.
- **`TRUSTED_PROXIES` unset** (the default): forwarded headers are not used for authorization at all. The connection address is matched, so a caller cannot claim an allowed address. Behind a proxy every caller then looks like the proxy and an IP rule never matches.

Behind a reverse proxy or load balancer, set it:

```bash
TRUSTED_PROXIES=10.0.0.0/8,172.16.0.0/12
```

The proxy must append the client address to `X-Forwarded-For` (nginx: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). `X-Real-IP` and `Forwarded` are never read directly. The IAM center and the token forms warn while it is unset.

## How fresh is a decision

| What changed | Takes effect |
|---|---|
| A person's role, own permissions, group grants (sessions) | On the next request: they are read on every request. |
| A custom policy | At once on the server that saved it, within 5 seconds on the others. |
| Project assignments, and group membership as custom policies and API tokens see it | At once on the server that handled the change; within 15 seconds on the others. |
| A token's scope, expiry or IP allowlist | On the next call on the server that handled the change; within 60 seconds on the others. |
| A token's *acting for users* setup | At once on the server that saved it; within 10 seconds on the others. The account a person resolves to is read again on every call. |

## What policies do not govern

- **Background work.** Scheduled jobs (inference polling, alert evaluation, analysis and red-team runs, knowledge-base ingestion) run without a principal. A policy restricts the person who starts something, not a job that was already scheduled.
- **Realtime connections.** A WebSocket is decided once, when it connects.
- **Public and self-authenticated routes**, by design.
- **Individual resources.** The gates decide on services. A rule about one agent or one model is accepted by the Access check and the preview, but nothing asks it at the gate yet, so the editor refuses a deny of that kind. The exceptions are [portals](#portals): opening one and running an agent through it are decided per portal and per agent; the [session actions](#sessions-and-approvals) of an agent; and the access lists of [MCP servers](#access-lists-on-mcp-servers) and skills (`mcp-server.use`, `skill.use`), which are decided per record for the person a call is made for.

## API

The IAM API is part of the dashboard API: it authenticates with the session cookie, not with an API token. Its service is `iam`: `GET` needs `read`, every change needs `admin`.

| Endpoint | Purpose |
|---|---|
| `GET /api/iam/catalog` | Services, actions, resource types, context attributes and channels. Each action says where a real request is decided on it (`enforcedIn`: `dashboard` and `api` for a service action and for the session actions, `portal` for `portal.use`, `agent.invoke` and `agent.approve` where portals exist); an action without it is only evaluated by the Access check. `enforced` is `true` when a request is ever decided on the action (the actions with `enforcedIn`, and the level groups); `false` means the policy editor labels the action "not enforced by a runtime check", so a rule written on it has no effect on real requests. |
| `GET /api/iam/policies`, `GET /api/iam/policies/{policyId}` | Built-in and custom policies. |
| `POST /api/iam/policies`, `PUT /api/iam/policies/{policyId}`, `DELETE /api/iam/policies/{policyId}` | Create, change (also enable and disable) and delete a custom policy. |
| `POST /api/iam/policies/compile`, `POST /api/iam/policies/preview` | Compile a draft, and see who it would affect. Read-only. |
| `POST /api/iam/simulate` | The Access check. Read-only. `principal` is a user, a token, or (for the portal actions in the `portal` channel) `{ "type": "group", "id": ... }`; the portal channel also takes `context.embedded` and `context.test` and a network boundary is checked against `context.ip`. For a portal, ask `portal.use` on the resource `{ "kind": "resource", "type": "portal", "id": ... }`, or `agent.invoke` on an agent with `context: { "channel": "portal", "portalId": ... }`; the answer includes the portal's name, mode and the number of people and groups on its list. For a session action (`agent.approve`, `agent.session_view_others`, `agent.session_manage_others`) ask on an agent with `context: { "ownerId": <user who started the session>, "approvers": "owner" \| "owner_or_admin" \| "project_members" }`; the answer includes the session it assumed. |
| `GET /api/iam/decisions/{decisionId}` | A refusal the caller saw, as an access check. |
| `GET /api/iam/principals`, `GET /api/iam/principals/{type}/{id}` | People and tokens with their effective levels. |
| `GET /api/iam/principals/user/{id}/activity` | A person's recent activity: usage by service over `days` (default 30, at most 90) and the latest `limit` audit rows they are the subject of. |
| `GET /api/tokens/{id}/delegation`, `PUT /api/tokens/{id}/delegation`, `DELETE /api/tokens/{id}/delegation` | The [acting-for-users](#acting-for-a-user-verified-identity) setup of an API token. Owners and admins only, never upward. `PUT` takes `{ enabled, trust: { issuer, audience, algorithms, keys: { hsSecrets: [{ kid, secret? }], pem?, jwksUrl? }, maxTokenAgeSeconds?, clockSkewSeconds? }, mapping: { matchBy, jit, groupMap? }, allowPrivileged }`; a key id without a `secret` keeps the stored one. Secrets are never returned. |
| `GET /api/iam/audit`, `GET /api/iam/audit/export` | Denials and policy changes (`kind=denials` or `changes`). |
| `GET /api/iam/settings`, `PUT /api/iam/settings` | Tenant API token rules. |
| `GET /api/iam/engine/stats` | Engine health, decision counters, the workspace's policy set, undeclared routes. |
| `GET /api/auth/session` | Besides the user, `effectivePermissions` (a level per service) and `effectiveProjectId`, which the dashboard menu follows. |

A policy is `{ policyId, name, description, effect, enabled, spec, cedar, statementCount, ... }`. Send `name`, `description`, `enabled` and either `spec` or `cedar`. Errors are `{ error, code, details? }`; `code: "validation"` carries `details` with a `message` and, for Cedar text, a `line` and `col`.

## Related

- [Authentication](/guide/authentication): sign-in, API tokens, expiry rules and IP allowlists.
- [Upgrading to the policy engine](/guide/upgrading-to-the-policy-engine): what changes for an existing installation and how to see it first.
- [Multi-Tenancy](/guide/multi-tenancy): workspaces, projects and members.
- [Health Checks](/guide/core-health): the readiness endpoint.
