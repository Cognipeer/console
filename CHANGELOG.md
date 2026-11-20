# Changelog

For the full changelog, see [docs/changelog.md](docs/changelog.md). Released versions are described in the
[release notes](docs/releases/index.md); this page lists what is already merged and not yet in a release.

## Unreleased

### Incompatible changes

- **Plan limits have no shadow mode.** A hosted deployment (`DEPLOYMENT_MODE=saas`) always enforces the plan limits of
  every organization; a self-hosted one (`onprem`) never measures or refuses them. `PLAN_LIMITS_MODE` and
  `PLAN_LIMITS_DEFAULT_ENFORCEMENT` are no longer read, a license `plan.enforcement` is ignored, and limit events of
  the old measure-only mode are no longer shown. A self-hosted install on MongoDB must set `DEPLOYMENT_MODE=onprem`,
  or it runs with hosted plan limits.
- The OpenAI Assistants-compatible adapter is removed (`/client/v1/assistants`, `/client/v1/threads`, and the Studio
  card for it). Use the agent runs and sessions API, the Responses API or chat completions instead.
- Agent **schedules** are replaced by [triggers](docs/guide/agent-triggers.md). Existing schedules are not converted:
  create a trigger of type `schedule`. The `schedule.fired` and `schedule.failed` webhook events become
  `trigger.fired` and `trigger.failed`.
- The per-agent **Execution** settings are gone (background on/off, default mode, sync timeout, background timeout and
  the callback fields that lived there). How long a call waits is `AGENT_SYNC_TIMEOUT_MS` and how long a run may take is
  `AGENT_BACKGROUND_MAX_DURATION_MS`, for the whole deployment. The agent's default callback is `config.callback`
  (Studio: Build → Callback & budget) and its default session budget `config.budget`. The
  `agent_background_disabled` error no longer exists.
- A call that is still running when its wait window ends no longer fails: it answers `202` with a `Location` header and
  the run carries on. Clients that treated a long call as an error should read the run instead.
- `/responses` and `/chat/completions` run an agent's **published** version by default (the draft only while nothing is
  published); `"version": "draft"` selects the draft. The id of an agent response is `resp_<runId>`.
- The unused `/api/models/v1` prefix, the unmounted `src/server/api/routes/**` tree and the dashboard
  `GET`/`POST /agents/:agentId/conversations` routes are removed; the live API is under `/api/client/v1` and the
  Sessions routes.
- `@cognipeer/console-sdk` 4 drops `agents.chat` (use `agents.responses` or the runs API).
- **File providers follow the deployment's endpoint rules.** On the hosted service (`DEPLOYMENT_MODE=saas`) the address
  of a file provider (the endpoint of an S3, S3-compatible or Azure Blob provider, the URI of a GridFS provider) must be
  a public one, or lie in a private network that the operator has opened for the organization with
  `PROVIDER_PRIVATE_NETWORKS` (see [Provider endpoints and private networks](#provider-endpoints-and-private-networks)).
  Any other private, loopback, link-local, carrier-grade NAT or cloud metadata address is refused when the provider is
  saved or tested **and whenever its storage client is built**, so an existing provider that points at such an address
  stops working there until its network is opened: its calls answer `502 storage_failure` and `field` names the setting
  to change. A hosted deployment accepts `mongodb+srv://` GridFS URIs (every host in the SRV record is checked the same
  way), **Skip TLS verification** and plain `http://` endpoints on S3, S3-compatible and Azure Blob providers (the
  address rules apply to them either way, and Microsoft Entra ID sign-in still needs https). It refuses local sockets,
  the `tlsCAFile`, `tlsCertificateKeyFile` and `tlsCRLFile` options and the sign-in methods that use the identity of the
  server (`MONGODB-OIDC`, `GSSAPI`, `MONGODB-X509`, `MONGODB-AWS` without a key in the URI) in a GridFS URI. A
  self-hosted install (`DEPLOYMENT_MODE=onprem`) accepts private addresses unless `OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK`
  is set to `true` (`OUTBOUND_HTTP_ALLOWED_HOSTS` then lists the exceptions). See [Which endpoints a provider may
  use](docs/guide/files.md#which-endpoints-a-provider-may-use).
- **Self-hosted installs on MongoDB: set `DEPLOYMENT_MODE=onprem`.** The mode defaults to `onprem` on SQLite and to `saas`
  on MongoDB (`docker-compose.yml` sets `onprem`), and a value other than `saas` or `onprem` is ignored. A self-hosted
  MongoDB install that does not set it is treated as the hosted service, which now also decides the file-provider rules
  above. Setting it changes the default of `MONGODB_SINGLE_DATABASE` to `true`, so an install whose tenants live in
  per-tenant databases must also set `MONGODB_SINGLE_DATABASE=false`. See
  [Deployment mode](docs/guide/configuration.md#deployment-mode).
- **The client Files API answers more exactly.** A missing bucket or file is `404` (`bucket_not_found`,
  `file_not_found`) where most routes answered `500`. A failure of the storage provider is `502`, `503` or `504` with a
  sentence made for people (`storage_failure`, `storage_unavailable`, `storage_timeout`) instead of `500` with whatever
  the store said. A `keyHint` with a `.` or `..` segment, a control character, an unpaired surrogate or more than 512
  characters is `400` before anything is stored or counted, and so is a key the store cannot hold (a name over its
  limit, a part over 255 bytes on MinIO or a local disk): `400 invalid_request`, not a storage failure. Creating a
  provider under a key that is already used is `409 duplicate_key` (it was `500`). See
  [Files API](docs/api/files.md#errors).
- **A switched-off bucket is read-only, and a bucket's prefix is fixed once it holds files.** The files of a disabled
  bucket can still be listed, fetched, downloaded and zipped (a listing is read from the console's database, so it does
  not need the provider), and only a write (an upload, a delete, an import) answers `409 bucket_inactive`; before, every
  call on a disabled bucket was refused and the client API answered `500`. A bucket's prefix can be changed only while
  the bucket has no files (`409 prefix_locked`): it could be changed through the API before, which left the files behind
  in the old location.
- **Provider keys and the local disk driver are checked when a provider is created.** A new provider's key, for every
  kind of provider and not only file providers, cannot be `.` or `..` and cannot hold `/`, `\` or a control character,
  because it names the provider's folder in the store (`400 provider_settings_invalid`, `field: "key"`). The local
  filesystem driver takes a **Base directory** only on a self-hosted install and only from an owner or an admin (through
  the API, the person the call acts for), and a **Subdirectory** only as a relative folder inside it: no `..`, no
  leading `/` or `\`, no drive letter. The subdirectory rule, and the rule that the key stays inside the organization's
  folder, are applied again whenever a stored local provider is used, so a provider saved with a subdirectory such as
  `/files` answers `502 storage_failure` (`field: "subdirectory"`) until it is edited. See
  [Local filesystem](docs/guide/files.md#local-filesystem).
- Agents get one `read` tool instead of `sandbox_read_file`, `session_files_read` and `session_files_view_image`. The
  name `read` is reserved: a custom or MCP tool with that name is left out, with a warning. Stored approval policies that
  name the old tools apply to `read` at run time.
- The per-browser MCP endpoint (`/api/client/v1/browser/:browserKey/mcp/sse` and `/mcp/message`) and the browser page's
  **Get MCP URL** are removed: publish a browser as an internal MCP server instead (see
  [Browsers through the MCP module](#browsers-through-the-mcp-module)). `@cognipeer/console-sdk` 4 drops
  `client.browserMcp`.

- **Testing an agent needs write access to Agents.** Running an evaluation suite whose target is an agent, scanning an
  agent red-team campaign, and creating or changing an agent target or campaign also need `agents` Write, the level of
  Studio chat and of the agent API. It is checked before a run is created. An API token gets its owner's level capped by
  its scope, so a CI token without the Agents scope now gets `403` (`service: "agents"`, `required: "write"`) on agent
  suites and agent campaigns: add the scope to it. Tests of a model, a Knowledge Engine module or an external endpoint
  are not affected. See [Calls that need a second service](docs/guide/authorization.md#calls-that-need-a-second-service).
- **The GitHub, GitLab and Azure DevOps webhook presets are retired.** A webhook trigger takes the `generic` preset
  only, with the authentication modes `bearer`, `header`, `signature` and `standard_webhooks`; a write that names
  `github`, `gitlab` or `azure_devops`, or the modes `github_signature`, `gitlab_token` or `basic`, is `400`. A trigger
  saved with one of them stays in the list, read-only (`webhook.retired: true`), and receives nothing: its hook URL,
  **Run now** and `…/webhook/rotate-secret` answer `410 webhook_preset_retired`. Convert it by changing its type to
  `connector` (Studio: **Convert to connector trigger**; it needs the Connectors module and a connector of the vendor's
  package) or to a generic webhook, which gets a new URL and secret. See [Vendor presets were
  retired](docs/guide/agent-triggers.md#vendor-presets-were-retired).
- **Agents without an approval setting now ask before a tool that is not read-only.** An agent created through the API
  without a `humanInTheLoop` setting used to run every tool without asking. Now a tool of any source (MCP server,
  OpenAPI tool, managed tool such as a connector action, Console's own tool) asks unless it is marked read-only. An
  attended session run pauses for an approver. A run with nobody to answer (schedules, webhooks and other triggers,
  channels, API calls without a session, evaluations) refuses the call, and the message names the fix: set the tool to
  *Never ask*, or send `humanInTheLoop.toolApproval.tools` with `"never"`. Agents whose owner switched approval off
  (`toolApproval.enabled: false`) keep running tools without asking, read-only tools no longer ask by default (an
  explicit per-tool *Always ask* still wins), and client tools are unchanged. See [Which tools
  ask](docs/guide/agent-approvals.md#which-tools-ask) and [Unattended
  runs](docs/guide/agent-approvals.md#unattended-runs).
- The document metadata key `_crawlerKey` is reserved. A crawler stores its key there on the pages it sends to the
  Knowledge Engine, and the key is dropped from the metadata of every other ingest.
- **MCP servers have stricter defaults** (see [MCP server security](#mcp-server-security)):
  - On a hosted deployment (`DEPLOYMENT_MODE=saas`) stdio (npx / uvx) servers no longer run as subprocesses unless
    `MCP_STDIO_ENABLED=true`. Self-hosted installs keep them on, and sandbox execution is unaffected.
  - A stdio server names an exact package version (`name@1.2.3` for npx, `name==1.2.3` for uvx) when it is created or
    its package or runtime changes. Servers saved earlier keep running and stay editable.
  - Stdio packages are installed without npm install scripts and without uv source builds; a package that needs
    either no longer starts.
  - A server passes caller headers on by name only: accepting caller headers needs the list of names. A server saved
    with caller headers accepted and no names passes none on and logs a warning once; list the names on its
    **Security** tab.
  - Serving a server at its public URL (making it public, or moving a public one to another address) needs admin-level
    `mcp` permission.
  - A token limited to some MCP servers reaches only those on every MCP route (calls, update, delete, tool refresh) and
    cannot create servers.
  - Tool definitions of remote, stdio and OpenAPI servers are pinned. A tool refresh that brings a new or changed
    definition holds it until an operator approves it on the **Security** tab; the policy *Accept changes and record
    them* keeps the earlier behaviour. A definition the scan rates high always waits. The tools a server holds when it
    is upgraded count as approved.
  - In an agent run, MCP tools whose names clash with each other or with another tool are offered as
    `<serverKey>__<tool>`, and MCP tools come after the agent's other tools. Approval settings still use the tool's own
    name.
  - A server's guardrail is chosen by key and the guardrail's own mode applies: `guardrail: { "guardrailKey": "..." }`
    without a `mode` now binds it (it used to leave the server unguarded), and a key that does not exist is refused
    (`400`). `{ "mode": "off" }` removes the guardrail. A server saved with `mode: "monitor"` keeps evaluating without
    blocking until its guardrail is chosen again; one saved with a mode and no key keeps the default tool guardrail.
  - The managed **MCP protection** guardrail (`mcp-protection`) of v1.34.0 is no longer created, offered or selected
    for new servers. Where it was created it stays as an ordinary guardrail, and servers bound to it keep it; naming
    it where it was never created is refused like any other missing key.
  - An agent's tool guardrails also run on calls to MCP servers that have a guardrail of their own; they used to be
    skipped there.

### Agent runs and run classes

- Every agent turn from the API is a **run** (`run_<id>`) on one engine: Responses, chat completions, A2A, sessions,
  triggers and the runs API. A call waits up to `AGENT_SYNC_TIMEOUT_MS` (10 minutes) and then answers `202` with
  `Location` and `Retry-After` while the run continues; a run may take up to `AGENT_BACKGROUND_MAX_DURATION_MS`
  (30 minutes).
- **Run classes.** `default` runs are capped per tenant (`AGENT_RUN_MAX_ACTIVE_PER_TENANT`, 250; per project, off by
  default) and a run over the cap is `429 agent_run_concurrency_limit`. `deferred` runs use their own queue and workers
  (2 running, up to 10000 queued or scheduled) and expire after 24 hours (`expired`).
- **Scheduled runs**: `run_at` or `delay_seconds` (up to 30 days) start a run later (status `scheduled`).
- **Idempotency** on every mode: `Idempotency-Key` (up to 255 characters), `409 idempotency_key_conflict` for a key used
  with another request; the `trigger:` and `hook:` prefixes are reserved (`400 idempotency_key_reserved`).
- **Runs API** under `/api/client/v1/agents/runs`: create (`wait`, `Prefer: wait=N`), list with filters, queue view, get
  (`?wait`), cancel, events (also as SSE) and actions for a run that waits on a person. Cancelling is one meaning on four
  routes: the runs API, `POST /agents/sessions/{id}/cancel`, `POST /responses/{id}/cancel` and A2A `tasks/cancel`.
- Callbacks (`callback_url`, or the agent's `config.callback`) and `agent_run.*` webhook events are for runs that ended
  after the call returned; deliveries are signed (`x-cognipeer-signature`), retried 5 times and sent from their own queue.
- A server that shuts down hands its runs over (`interrupted`), a run whose worker disappears is closed as `worker_lost`,
  and retention (`AGENT_RUN_RETENTION_DAYS`) never deletes a queued, running, scheduled or waiting run.
- `GET /responses/{id}` reports `background: true` for a run that was started with `background: true`, also when the
  call streamed; a `service_tier: "flex"` call reads `false` (it is queued, but not a background request).
- A waited call whose run is ended elsewhere before it finishes (the server shut down and handed its runs over, or the
  worker was lost) answers `503 agent_run_interrupted` (retryable; tool side effects may have happened) instead of the
  partial answer its turn had produced, and a stream ends with an `error` event and `response.failed`. Graceful shutdown
  drains the runs **before** the HTTP server waits for its open connections (`AGENT_RUN_DRAIN_TIMEOUT_MS` applies there),
  and open session event streams are ended (clients reconnect).
- A run's retention (`AGENT_RUN_RETENTION_DAYS`) is counted from when it finished, whatever way it ended, and for a
  scheduled or deferred run from its due time, so a run scheduled far ahead is not deleted soon after it ran; on MongoDB
  the idempotency key now lives as long as its run.
- A due scheduled run is promoted only while the tenant (or project) is under its default-class active-run cap; at the
  cap it stays `scheduled`, so it can start later than `run_at`.
- A paused run whose pause is dropped (a new message to an agent set to cancel pending requests, a session truncate,
  `onTimeout: cancel`) now ends `canceled` (`canceled_by_caller`) with its callback and `agent_run.canceled` event,
  instead of staying `requires_action`.
- After a pause, run callbacks carry an event id of their own for each outcome (`evt_<runId>_<event>_<generation>` from
  the second one on) and a late delivery of an older event no longer overwrites the state of a newer one.
- Answering an approval inline continues the paused run: the response id is `resp_<runId>` of that run, its events cover
  the continuation (they no longer stop at the pause), and a timeout continuation (`onTimeout` deny or allow) is labelled
  `timeout` in the session events.
- The answer to a pause is part of the paused run's events too: `action.resolved` (also when a timeout denies or ends the
  request, then with the `session.status_idle` that closes the pause) and a client tool's `agent.tool_result` carry the
  run's `run_id`, so `GET /agents/runs/{runId}/events` and its stream no longer skip them.
- A run the server ends from outside its turn (the shutdown drain, `interrupted`; a worker that stopped sending heartbeats,
  `worker_lost`) now closes its session events like a failed turn: `session.error` (`agent_run_interrupted`) and
  `session.status_idle` with `stop_reason: error`, with the run's `run_id`. A client that follows the run or the session and
  waits for the idle event is no longer left waiting (after a drain the log held nothing, or a `cancelled` idle that came
  after the stream had been ended), a follower on the draining node gets both events before its stream ends, and the session
  no longer stays `running`.
- The agent-run quota counts a run only once it is admitted (a conflict or a concurrency refusal uses no unit), and a
  start refused before its run exists removes the session that the same request created. A queued run whose job fails
  before it claims its run is no longer lost: the reconciler republishes it.
- Streams (runs API, `/responses`, chat completions) check the active-run caps and the agent quota before they open: over
  a limit the answer is a plain JSON `429` (`Retry-After` 30 s for the cap, 60 s for the quota), not an `error` event;
  non-stream concurrency `429`s carry `Retry-After: 30` too. Long-polls (`?wait`, a trigger's Run now) stop when the
  client disconnects.
- A body that is not a JSON object is `400 invalid_json` on the runs API, `/responses`, `/agents/responses`, chat
  completions, embeddings and image generation (it carried no `error.code` on the last three); an
  `Idempotency-Key` replay of a `stream: true` runs-API request answers as a stream; a remote `file_url` / `image_url`
  has to arrive within the outbound timeout (`400 attachment_unreachable`), and a malformed percent-escape in its name no
  longer fails the call.
- An A2A task that failed after the run started (`message/send`, `message/stream`) reads the run's own public message,
  the one `tasks/get` and the runs API return, instead of the provider's error text, which can name its endpoint,
  deployment or request ids; an error the caller can act on keeps its message.
- Responses `usage` always carries `input_tokens_details.cached_tokens` and `output_tokens_details.reasoning_tokens`
  (`0` when not reported; `reasoning_tokens` is `0` for an agent run). `reasoning` is applied to runs that execute in the
  request only: a queued (`background`, `flex`, `POST …/runs` without `stream`) run uses the agent's own effort.

### Agent templates

- **Agent templates**: 25 ready-made agents (support, knowledge, engineering, research, sales and marketing, operations,
  multi-agent) in a gallery under Agents → Templates. **Use template** creates a draft agent with your model, knowledge
  bases and guardrails, its `tpl-` skills (reused when they exist) and the suggested [triggers](docs/guide/agent-triggers.md)
  **disabled**; a webhook trigger's secret is shown once. Creating is all-or-nothing. Each template shows whether the
  project can run it (ready, needs setup, unavailable). New dashboard routes `GET /agents/templates`,
  `GET /agents/templates/{templateKey}` (agents read) and `POST /agents/templates/{templateKey}/instantiate` (agents
  write); the agent records `metadata.template`. See [Agent templates](docs/guide/agent-templates.md).

### Responses, chat completions and models

- `/responses` and `/chat/completions` serve **models and agents**. `model: "agent:<key>"` is an agent; a bare name is a
  model of the project first, then an agent, and `404 model_not_found` when it is neither. Access follows the resolved
  target: the Models service for a model, the Agents service for an agent. A model target is translated to a chat
  completion and nothing of it is stored.
- Agent responses stream (`response.*` events), take `previous_response_id`, `background`, `service_tier: "flex"` (a
  `deferred` run), `GET` and `cancel`, and answer `202` past the wait window. Agent chat completions stream with a
  keep-alive comment and `stream_options.include_usage`.
- `GET /models` lists `agent:<key>` entries, so an OpenAI-compatible client can pick an agent from its model list.
  `GET /models` and `GET /models/{id}` admit a token that holds Models **or** Agents (read): an Agents-only token lists
  only agents (no models, no providers) and fetches `agent:<key>`, while fetching a model id needs Models (`403`).
- Chat completions with an agent model check `version` like `/responses` (a positive integer, a numeric string or
  `"draft"`; otherwise `400 invalid_version`, an unknown version `404 version_not_found`). The transcript match that
  continues a session now covers file and image references and the OpenAI `user` field, and continues a session only when
  exactly one of the owner's sessions matches (an ambiguous transcript starts a new session).
- `attachments.accepts_images` on `GET /agents/{key}` is `false` while uploads are off or the bucket is unusable.
- **Structured output** per request in each dialect (`text.format`, `response_format`, an A2A data artifact).
  `GET /agents/{key}` returns `variables_schema` and `output_schema`. Studio: Build → Variables and Output.
- **Variables.** An agent can declare typed variables (`config.variables`: a name, a type of text, number, integer,
  yes/no or JSON, required or optional, allowed values, a default) that a caller sends next to the message as
  `variables` (runs API, `/responses`, `/chat/completions`, A2A `data` parts, triggers). They are checked before the model
  is called: a missing required value or a wrong type is `400 invalid_variables` and nothing is spent. The prompt reads
  them as `{{variables.<name>}}` and the model also gets them as a `Variables` JSON block in the user message. They suit
  runs a program starts. Chat clients cannot send them, so a required variable without a default refuses every chat
  message that arrives through the API: on an agent that is also used in chat, keep variables optional or give them a
  default. Values belong to the request that carries them: a session does not remember them, the prompt is rendered
  again on every turn, and the block stays in the history of each turn that sent one. Studio explains this in
  Build → Variables and warns next to a required variable that has no default.
- Prompt templates insert a value as it is. An agent's instructions, the prompt library's render endpoint
  (`POST /prompts/{key}/render`) and the Prompt Studio preview no longer turn `&`, `<`, `>` and quotes into HTML entities
  (`Tom & Jerry` used to reach the model as `Tom &amp; Jerry`); `{{x}}`, `{{{x}}}` and `{{&x}}` give the same text.

### Model catalog

- **Create Model** in the Model Hub opens an **Add model** catalog first: the models the selected provider can serve,
  listed in real time from the provider's own list API with its stored credentials (OpenAI, OpenAI-compatible servers,
  Together, Anthropic, Azure OpenAI deployments, Bedrock, Cohere, Mistral OCR, Azure Document Intelligence), from the
  market reference catalog (Vertex AI) or from a built-in list (drivers without a list API). Each row shows the
  category, context window, capabilities, price where known and whether the project already has the model. Picking
  one opens the create form filled in, picking several creates them with default settings after a confirmation that
  says how many have no known price (they get 0 prices), and **Enter custom model** opens the empty form with the
  provider preselected. The **Model ID** field of the create and edit forms suggests the same models. A listing
  follows the outbound rules of **Test connection** and never shows a credential or the provider's response
  body. New dashboard route `GET /api/models/providers/{providerKey}/catalog`, which needs models **write** although
  it only reads, because each call spends the provider's credentials; a provider outside the project answers `404`, a
  disabled one `409 provider_disabled`, and a listing the provider refused is a `200` with the reason in `error`. See
  [Add a model from the provider catalog](docs/guide/model-hub.md#add-a-model-from-the-provider-catalog).

### A2A

- `message/send` can answer without waiting (`blocking: false`), `message/stream` streams status and artifact updates,
  messages take file and data parts, and the agent card lists the accepted file types.
- A `message/stream` client that disconnects no longer cancels the task. `tasks/resubscribe` (`{ "id": … }`) reattaches:
  the current Task, then status and artifact updates until the task is final (a finished task, or one waiting on input,
  answers the Task and its final status at once; one resubscribe stream follows a task for up to 60 minutes).
  `tasks/cancel` works in any non-final state; a task that cannot be canceled answers `-32002` (`TaskNotCancelable`,
  earlier `-32004`).
- `message/send` answers a Task in state `canceled` for a run that was stopped while the call waited, and a Task in state
  `failed` (with `metadata.errorType` / `errorCode`) for a run that failed after it started, the agent quota refusal and
  a still-pending request included; a refusal before the run exists stays a JSON-RPC error.
- **Public A2A** (`/api/public/a2a/...`): a task and its session are bound to the caller that created them. Ids are
  `run_<runId>.<nonce>` and `<sessionId>.<nonce>` and must be handed back whole; without the right nonce `tasks/get`,
  `tasks/cancel` and `tasks/resubscribe` answer `-32001` and a `contextId` answers `-32602` (`unknown contextId`).
  Public conversations created before this change can no longer be reached from the public route. The variables of a
  public caller's `data` part are external content and never reach the system prompt (the declared defaults do).

### Triggers and incoming webhooks

- **Triggers** (Studio: Ship → Triggers; `/agents/{key}/triggers` on both APIs) start an agent by their `type` and that
  type's settings object: a cron `schedule` in an IANA timezone, `once`, `manual` or `webhook`. An agent can have several
  triggers (a schedule one and a webhook one, say); each has one type. A fire is a queued, unattended run in a new session
  owned by `system:trigger:<id>`, with the idempotency key `trigger:<id>:<slot>`; **Run now** and a run history per
  trigger. The scheduler runs on every node and the database picks one winner per slot
  (`AGENT_TRIGGER_TICK_MS`, `AGENT_TRIGGER_MISFIRE_GRACE_MS`). `trigger.fired` and `trigger.failed` are webhook events.
  The limits, quota, spend and usage of a scheduled, once or webhook fire are counted against the trigger's last
  updater (its creator until someone changes it); **Run now** counts against the person and API token that pressed it.
- **Incoming webhooks**: a trigger of type `webhook` starts when something posts to
  `POST /api/public/hooks/{tenantId}/{hookId}` (no API token; each delivery proves the trigger's secret). A generic
  sender with four ways to prove the secret (`bearer`, `header`, `signature` and `standard_webhooks`), an event
  allow-list and payload filters, a Mustache prompt template, event-derived variables, de-duplication, a per-trigger run
  rate (`AGENT_WEBHOOK_RATE_LIMIT_PER_MINUTE`), secret rotation with a grace period, **Run with this payload** (with
  `dry_run`) and a delivery log. Event text reaches the model only in the message, marked as external data, never in the
  system prompt. The instructions still read the declared defaults and the variables the trigger sets to a fixed value
  (not a tag): `{{variables.<name>}}` of a webhook run is no longer empty.
- **Connector triggers** (Enterprise Connectors module): a trigger of type `connector` starts an agent when a connector
  reports an event, such as a pull request opened, an issue changed or a new row in a table. The connector's package
  declares its triggers. A `webhook` trigger is registered at the service for you (when that cannot be done it shows a
  callback URL, a secret and the steps to set the hook up by hand), and a `poll` trigger checks the service on a cron
  `schedule` and reports what is new. Triggers that listen to the same connector, trigger and parameters share one
  subscription. The event is the package's own flat data (`payload.draft`, not the vendor's request body), and it goes
  through the same event list, filter, prompt template, de-duplication and run limits as a webhook trigger. New:
  `type: "connector"` with a `connector` object, `connector_subscription` on the trigger, `POST …/connector/retry`, and
  the **Connector** option in Studio under Ship → Triggers. The PR Reviewer and CI Failure Triage templates use the
  GitHub connector. Without the module a stored connector trigger can be read but not created. See [Connector
  triggers](docs/guide/agent-triggers.md#connector-triggers).
- Crawler cron schedules fire again (a due slot was never detected) and every scheduler slot is claimed once across
  replicas.

### File outputs

- Agents can create files without a sandbox: the `session_files_create` and `session_files_append` tools write into the
  session's bucket. File outputs are independent of uploads: with uploads on and a bucket set they are on by default,
  with uploads off they stay off until turned on, and the read tools are offered when uploads **or** outputs are on.
  `attachments.outputs` on `GET /agents/{key}` shows the effective setting.
- Files an agent produced come back on Responses, chat completions (`output_files`, `file_path` annotations) and A2A
  artifacts. They are stored byte for byte (no text copy, a Markdown file keeps its own object, an append keeps its line
  breaks).

### Text recognition (OCR) screens

- The OCR settings have screens: a shared form (off, scanned pages only, or every page; the project's OCR or vision
  model or the local engine; languages; page cap; also read images) in the Document Store upload and the Markdown tab
  of a file ("Convert again with text recognition"), the Knowledge Engine create and edit screens (an Extraction
  section after Chunking), the agent's Files settings (Text extraction (OCR)) and the crawler's Content extraction.
  A converted file shows how many pages were read ("OCR · 3/5 pages"), a Knowledge Engine document shows the progress
  of a file that is still being read, and a document with a stored original has a Re-extract action.
- Saving a crawler's HTTP settings no longer drops an OCR option that was set through the API.

### Knowledge Engine

- **OCR per knowledge base.** A module gets an optional `extraction.ocr` setting (`mode` `auto` or `always`, an optional
  OCR or vision `modelKey`, `languages`, `maxPages`, `images`; `null` clears it), and an upload may carry its own
  `extraction` or switch it off. Scanned PDF pages and images are read by the project's model or by the server's
  built-in offline engine. With `async: true` (and a module that keeps files in a bucket) the pages are read by the
  ingest job: the document stays `pending` with `extraction.stage` and `extraction.progress`. A document read with OCR
  carries `extraction` (`sourceType`, `ocrPages`, `pageCount`, ...). A re-index never reads pages again; re-ingest with
  `reextract: true` does, with the module's current settings. Without `extraction` nothing changes.
- Files uploaded to a Knowledge Engine module now go through the same zip-bomb and PowerPoint working-file guard as the
  Document Store, and pictures in Word and HTML files become short placeholders instead of base64 data URIs in the
  indexed text.
- A scanned file whose OCR could not run or finish (budget used up, model removed, out of time) is now reported as
  such, not as an unsupported format, and the cause is kept on a failed document. A re-extract that cannot finish its
  OCR answers 409 and keeps the previous text, and runs with the longer budget of a job. A request-level OCR setting
  is ignored (no pages are read) when the module does not exist or is not active.
- An upload whose scan or image OCR could not read answers `422` with `code: "ocr_incomplete"` (the async upload's
  document is `failed` with the reason). An image read with OCR is its text alone, without the size and format lines
  or an "Extracted Text" heading.
- A folder or permission entry that is refused fails the upload before any page is read, and a refused re-extract
  leaves the document's folder and permissions as they were. A document deleted while its pages are read or embedded
  is not indexed, and what the job had written for it is removed; a re-ingest of a document deleted while it runs
  answers 404, and one whose permissions change meanwhile applies its own to the row as it is then.

### Agent attachments and crawler

- **Agent attachments**: the Markdown copy of an attachment now always turns pictures inside documents into
  placeholders (it used to carry them as inline base64 images), and every attachment record may carry a
  `markdownExtraction` value. Pictures are read as text by OCR only when the agent turns that on.
- **Crawler**: a crawler with OCR on reads its file attachments through the shared extraction engine (the bundled
  offline engine, or the project's OCR model when one is set) instead of the CDN-loaded Tesseract, and the zip-bomb
  guard now applies to its attachments too. With a converter library older than 3.6 the crawler keeps its previous
  direct OCR call.

### File storage

- **OCR for Markdown copies.** `POST /client/v1/files/buckets/:bucketKey/objects` (and the Document Store's upload and
  Convert action) accept an optional `ocr` setting (`mode` `auto` or `always`, an optional OCR or vision `modelKey`,
  `languages`, `maxPages`, `images`) and an `images` policy (`inline`, `placeholder`, `omit`). Scanned PDF pages and
  images are read by the project's model or by the server's built-in offline engine; the file record gains an optional
  `markdownExtraction` with the settings and the result. Without `ocr` nothing changes.
- **S3-compatible storage and Azure Blob Storage** are new file providers. `s3-compatible-files` serves MinIO, Ceph RGW,
  SeaweedFS, Garage, Cloudflare R2, Backblaze B2, Wasabi and other stores with an S3 API at their own endpoint:
  path-style addressing is on by default, the region is optional, request checksums are sent only where an operation
  needs them (older stores reject the newer default), and an internal CA is trusted for this provider only with **CA
  certificate (PEM)**; **Skip TLS verification** is available on every deployment and off by default. `azure-blob-files`
  signs in with an account key, a SAS token, a connection string or a Microsoft Entra service principal, and also serves
  sovereign clouds, Azure Stack Hub and Azurite. The Amazon S3 driver (1.1.0) shares the S3 code: a provider that
  already carries a custom endpoint keeps every setting and gains the same messages and TLS options. See [Storage
  providers](docs/guide/files.md#storage-providers).
- **Provider form and Test connection.** Each driver's form is split into sections with a **Pre-flight** checklist, and a
  stored secret shows *Stored — leave blank to keep*. Credentials and settings are checked when a provider is saved and
  when it is tested; a refused value comes back as `400` with `code` (`provider_settings_invalid` or
  `provider_endpoint_not_allowed`) and the `field` to change, in the console and on `POST /files/providers` alike.
  **Test connection** lists, writes a test object, reads it back and deletes it within 10 seconds, names the step that
  failed in plain words (a wrong access key, a region or path-style mismatch, a missing bucket or container, an expired
  SAS, an untrusted certificate) and never blocks saving. The last result is kept and shown in the bucket list. See
  [Testing a connection](docs/guide/files.md#testing-a-connection).
- **The Document Store screens are rebuilt** (Data → Document Store). The bucket list shows usage tiles and the last
  connection test of each bucket's provider; a bucket opens on **Files**, **Settings** and **API** tabs. Files appear in
  folders with search and type filters, a file drawer (Preview, Markdown, Details), selection with **Download as .zip** (up
  to 50 files) and bulk delete, and an upload form with a queue, a destination folder and the effective limits. **Import
  from storage** registers objects that are already in the provider. A bucket can be deleted together with its files by a
  background job that carries on after an error (**Delete again**) and that the console queues again at start when a
  restart interrupted it; that is refused (`409 bucket_in_use`) while an agent keeps session files in the bucket or a
  Knowledge Engine module keeps the sources of its documents there. When asking again is refused because another
  bucket keeps files in the same folder (`409 storage_location_shared`), **Delete the bucket only** is the way out of
  a deletion that seems stuck: it leaves the files where they are. Reading needs *Read* on Files and changing needs
  *Write*. See [The Document Store](docs/guide/files.md#the-document-store).
- **Markdown copies in the Document Store** are made by a background job on the `files` queue, so an upload never waits
  for the converter: the row shows *Converting…* and updates itself, a failed conversion shows its reason and can be
  retried, and one that stays pending for five minutes can be started again. Images, audio, archives and Markdown files
  are not converted. The client API still converts before it answers when `convertToMarkdown` is true. See
  [Markdown copies](docs/guide/files.md#markdown-copies).
- **Files API.** A `keyHint` that ends in `/` names a folder. `X-File-Metadata` carries metadata in any language as
  ASCII with `\uXXXX` escapes, which `JSON.parse` reads back; the header is left out when the escaped JSON is longer than
  8,192 characters (the record has all of it). `Content-Disposition` carries the file name in ASCII and, percent-encoded,
  in `filename*`, and every download carries `Cache-Control: private, no-store`. A download, preview or zip of an object
  larger than the larger of twice `FILE_UPLOAD_MAX_MB` and 100 MB answers `413 object_too_large`. The name part of a key
  the console generates is at most 200 bytes of UTF-8 (a longer file name is shortened before the timestamp, and an
  extension is kept up to 32 bytes). An upload to the whole key of a session's file asks the same session permission as
  deleting it (`403 session_forbidden`); the answers about a session's file use the nested
  `{ "error": { "type", "message", "code" } }` form. The OpenAPI schemas `FileObject`, `FileBucket` and `FileProvider` now
  describe what the API returns (`id`, `name`, `size`, `markdownStatus`, `providerKey`, `hasCredentials` and the rest) and
  no longer list fields it never sent (`fileName`, `originalName`, `sizeBytes`, `markdownContent`, `credentials`); the
  examples use the real driver ids (`aws-s3-files`, not `s3`). The Files API page is rewritten from the routes: see
  [Files API](docs/api/files.md).
- **Storage calls fail and recover per tenant and provider.** The circuit breaker key is
  `file-<operation>:<tenantId>:<providerKey>` for upload, download, delete and list (before, two tenants that used the
  same provider key shared one circuit). A failure that says nothing about the store's health (a missing bucket or file, a
  rejected credential, a refused setting, a file that is too large) goes back to the caller without counting against the
  circuit. A change to a provider's settings (bucket, endpoint, authentication method) now reaches the next call: the
  pooled storage client is rebuilt when anything in its configuration changes (before, only a change of credentials did,
  and a settings edit seemed ignored until the cache entry expired), concurrent first uses share one build, and a client
  that is replaced is closed after `PROVIDER_RUNTIME_DISPOSE_GRACE_SECONDS`. See [Resilience](docs/guide/core-resilience.md)
  and [Runtime pool](docs/guide/core-runtime-pool.md).
- **Retry rules** are stricter for every caller of `withResilience` (file storage, model, vector, rerank, web search,
  decision and guardrail calls). HTTP 413 joins 400, 401, 403, 404, 409 and 422 as an answer that is not retried, the
  status is read from `status`, `statusCode` or an AWS SDK error's `$metadata.httpStatusCode` (AWS SDK failures with one of
  those statuses were retried before), Node's `ERR_INVALID_CHAR`, `ERR_INVALID_HTTP_TOKEN`, `ENOENT`, `ENOTDIR` and
  `EISDIR` end a call at once, and an error that carries `retryable: false` or `true` is trusted over the guesses made from
  its message.

### Sandbox

- An agent's sandbox secrets are kept out of tool output, out of files written back into the session and out of publish
  responses. A secret that can no longer be read (the key it was stored under changed) is marked
  `config.sandbox.secretsUnreadable: true`: saving the agent with a mix of masked and new values answers
  `409 sandbox_secrets_unreadable` (enter every value again to replace them; only masks keeps them), its tools run without secrets and say so,
  and Studio shows a warning.
- Environment fields of sandbox templates and instances are write-only: stored sealed and shown masked (Enterprise).
  An environment that cannot be decrypted is reported (`envUnreadable`) instead of dropped: a change that needs the
  stored values answers `409 sandbox_env_unreadable` and keeps the ciphertext, and the template editor asks for every
  value or none. A row opened with Replace and saved without a value keeps the stored one.
- Clearing an agent's callback URL removes the whole callback, and the stored secret with it (the masked secret read back
  next to no URL is accepted and dropped). The field is gone from the saved config: a callback sent as `{}`, with an
  empty `url` or as `null` is no longer stored as an empty object (or as a secret with nothing to sign), and the agent
  reads back without `callback`.
- An agent's sandbox environment variables and secrets can come from Config items (Config references) instead of
  values typed into the agent. Instances record how their environment was delivered (`envDelivery`), and snapshots
  record their environment fields. Secret values a sandbox launch carries are masked in tool output.

### Reminders and sessions

- **Reminders** (off by default; `AGENT_REMINDERS_ENABLED`, then per agent under Build → Advanced → Reminders). An
  agent sets a reminder for itself with `reminder_set`; the reminder wakes the same session later as a scheduled run on
  the `reminder` channel. The session page shows the wake turn live, and its Reminders tab fires a reminder now or
  cancels it. The client API lists and cancels reminders, `AGENT_REMINDER_MIN_DELAY_SECONDS`,
  `AGENT_REMINDER_MAX_HORIZON_HOURS`, `AGENT_REMINDER_MAX_ACTIVE_PER_SESSION` and
  `AGENT_REMINDER_MAX_FIRES_PER_SESSION` bound them, and an inactive agent cannot set one.
- **Agents → Sessions → Active / All** lists the sessions of every agent in the project: Active shows the sessions that
  are running or waiting for an approval, an answer or a budget raise (it refreshes on its own), All shows every session,
  most recent activity first. A row opens the session inspector on the agent page.
- A sub-agent that paused for an approval and resumed is one trace group (`@cognipeer/agent-sdk` 0.18 OTLP export).
  Sub-agent tool events carry a stamp, and a pending action names the delegating call (`delegationToolCallId`).

### Service switches

- An operator can switch services off for the whole deployment with `CONSOLE_DISABLED_SERVICES` or
  `CONSOLE_ENABLED_SERVICES`, or for one organization with the license `services` claim. Dependent services follow:
  switching off models also switches off agents, RAG and evaluations; switching off agents also switches off portals.
- The switch holds on every entry point: a dashboard or client API route of an off service answers
  `403 service_disabled` (or `402 service_not_licensed`), and realtime, schedulers and runtime paths skip it. Pages that
  read several services leave the off one out, and scheduled runs that fall due while agents are off stay scheduled.
  The License page lists each service as on or off, with the reason.
- The dashboard menu, the Services home, the launcher and the command palette leave out a switched-off service (and
  the pages that sit in another service's menu, such as Webhooks), instead of offering a page that answers 403.

### Browsers through the MCP module

- A browser is published from **MCP Servers → New MCP server → Internal service → Browser** and gets the MCP module's
  endpoints, tool toggles and renames, guardrail binding, logs and hubs. The `browser` provider exposes the browser
  agent tools plus `browser_open_session`, which returns the `sessionKey` every page tool takes; a session is driven only
  through the MCP server that opened it. Flow tools need no session.
- A browser server, and a composite server that includes one, is called with an API token only: creating or updating
  one with `accessMode: "public"` answers `400`, and the public MCP endpoint does not serve one.
- The browser's network rules (`BROWSER_BLOCK_PRIVATE_NETWORK`, the session allow and block lists) also apply to every
  redirect hop and to WebSockets. A redirect hop to a refused host closes the session and the action fails with the
  reason; a WebSocket to a refused host is closed with code `1008` before it connects.
- The browser forms pick the **Artifact bucket** from the project's file buckets.

### Egress proxy

- Behind an egress proxy (`HTTPS_PROXY`) the managed browser reaches sites whose names only the proxy can resolve.
  Its private-network guard treated every host the server's own DNS could not resolve as private, so in an
  air-gapped network every public site was refused (and a DNS server that never answered held every page until it
  timed out). Such a host is now left to the proxy when the request goes through it; a single-label or private-use
  name (`.corp`, `.lan`, ...) and an unresolvable host reached directly stay refused, a host that resolves to a
  private address is still refused, and for a request through the proxy the guard waits at most 3 seconds for DNS.
- `NO_PROXY` means what it means to curl and Go for the browser and the crawler's Playwright engine: `corp.example`
  covers its subdomains too. Chromium had read it as that one host and sent the subdomains to the proxy.
- A proxy variable spelled with non-standard casing (`HTTPS_Proxy`, `No_proxy`) is adopted under the standard names at
  startup, with a warning, so the browser, `fetch()`, axios and MCP subprocesses all see it.
- A browser navigation that times out names the hosts the page was still waiting on, and proxy errors
  (`ERR_TUNNEL_CONNECTION_FAILED`, `ERR_PROXY_CONNECTION_FAILED`, an untrusted certificate behind a TLS-inspecting
  proxy) say what the proxy did. Opening a tab with a URL waits for `domcontentloaded`, as `goto` does.
- `scripts/diagnose-egress-proxy.ts` (`npm run diagnose:egress-proxy -- <url>`) checks the proxy path end to end from
  inside the Console container. [Configuration](docs/guide/configuration.md#egress-proxy) describes the variables.
- `SANDBOX_INHERIT_PROXY_ENV=true` hands the console's proxy to sandboxes (Enterprise).

### Media from tools

- The `read` tool reads text, images, PDFs (text and page images) and videos (one contact sheet). A model that sends
  every argument (strict tool calling) can fill both `path` and `fileId`: the `fileId` is read when it names a tool
  image or a conversation file, otherwise the `path`.
- Images from tools, MCP servers and browser screenshots reach the model in a message after the tool results; text-only
  results are unchanged. The MCP endpoints pass image, audio and resource blocks through, by protocol version, and a
  browser screenshot can return the image inline (REST and MCP).
- New **web-e2e** sandbox template (Playwright, Chromium, ffmpeg); the sandbox base image adds `poppler-utils`.

### Configuration

- New settings for the agent run engine, all in the *Agent Runs* table of
  [Configuration](docs/guide/configuration.md#agent-runs): `AGENT_SYNC_TIMEOUT_MS`, `AGENT_BACKGROUND_MAX_DURATION_MS`,
  `AGENT_RUN_MAX_ACTIVE_PER_TENANT` / `_PER_PROJECT` (replacing `AGENT_BACKGROUND_MAX_CONCURRENT_RUNS_*`), `AGENT_DEFERRED_*`, `AGENT_RUN_RETENTION_DAYS`, `AGENT_TRIGGER_*` and
  `AGENT_WEBHOOK_*`. `.env.example` and `docker-compose.yml` list them.
- `openapi.yaml` in the repository root is the one canonical OpenAPI description of the client API (the copy under
  `docs/public` is gone; the docs build publishes the root file), and CI (`npm run test:openapi`) checks that its
  paths and the registered routes agree.
- [Configuration](docs/guide/configuration.md#deployment-mode) now documents `DEPLOYMENT_MODE` (`saas` or `onprem`): how it
  defaults, and what it changes (the file-provider endpoint rules, whether LDAP is offered, the default of
  `MONGODB_SINGLE_DATABASE`, support entry points and the IAM engine statistics). `FILE_UPLOAD_MAX_MB` and
  `FILE_UPLOAD_ALLOWED_MIME_TYPES` have a *Files* table, and `PROVIDER_RUNTIME_DISPOSE_GRACE_SECONDS` is listed with the
  other provider-runtime settings. `PROVIDER_RUNTIME_CACHE_TTL_SECONDS=0` means entries never expire.

### Provider endpoints and private networks

- **SaaS can reach private networks that the operator opens per organization.** `PROVIDER_PRIVATE_NETWORKS` lists, per
  tenant ID (or `*` for every organization), the CIDR ranges that the providers of an organization may use, and
  `PROVIDER_PRIVATE_NETWORKS_DENY` lists ranges that stay refused inside them. It covers model, embedding, image, speech,
  moderation, decision and file providers, so an S3-compatible store (MinIO, Ceph), an Azure Blob endpoint or a GridFS
  MongoDB in a customer's network can be used over a VPN or peering that the operator has set up. Both settings are read
  at startup on every process: restart after changing them. Loopback, link-local, cloud metadata, multicast and reserved
  addresses, Console's own addresses and the deny ranges are never opened. An entry that cannot be read opens nothing,
  and a deny list that cannot be read closes every opened network until it is fixed. A self-hosted install is not
  affected unless it sets `OUTBOUND_HTTP_BLOCK_PRIVATE_NETWORK=true`; the same rules then apply to it. See
  [Private networks on SaaS](docs/guide/providers.md#private-networks-on-saas) and
  [Provider private networks](docs/guide/configuration.md#provider-private-networks).
- **`mongodb+srv://` connection strings are accepted on SaaS** when every host in the SRV record passes the same network
  check: Console resolves the record when the provider is saved or tested and checks each target, and checks the
  connections again when it connects.
- **Skip TLS verification and plain `http://` endpoints are available on every deployment.** Both are the provider's own
  choice (S3, S3-compatible and Azure Blob providers; GridFS has the connection-string options `tlsInsecure`,
  `tlsAllowInvalidCertificates` and `tlsAllowInvalidHostnames`), and the address rules apply to them either way. A
  provider that uses Microsoft Entra ID with an `http://` endpoint is refused when it is saved, because Entra ID needs
  https. Certificate files, local sockets and server-identity sign-in methods in a GridFS connection string remain for
  self-hosted installs.

### Authorization

- The policy engine decides every request. The earlier legacy, shadow and monitor modes are gone: a policy is
  either enabled or disabled, and a refusal always carries a decision id. When the engine cannot decide, the
  request is answered `503 authorization_unavailable` instead of being allowed. The workspace owner's session
  always reaches the IAM center, so the owner can repair a policy that went wrong.
- Project permission levels narrow a person's access in that project: a level that is left on **Inherit** follows
  the person's workspace level, an explicit level caps it.
- A deny rule that cannot be evaluated for a request counts as a deny for that request.
- The session payload carries `effectivePermissions`, so the navigation shows only what the active project allows.
- Approving a pending tool call of an agent session is a permission of its own, `agent.approve`, and it is
  appointed: having Write access to Agents no longer approves somebody else's request. A built-in rule appoints the
  people the agent's *Who can answer* setting names (the person who started the session always may), an allow rule in
  the policy editor appoints more approvers (a compliance group), a deny rule narrows; it applies to the dashboard, the
  API and portals alike. Ending somebody's open approval as a side effect (cancelling a paused run, a new message to an
  agent that cancels pending requests) takes the same permission; answering a question follows the session instead.
  The timeout sweep is recorded in the audit log as `system`. When the engine cannot decide who may answer, the answer
  is `503 authorization_unavailable` with nothing recorded. The session page and the Sessions list show the server's
  verdict (`canResolve`, `resolveBlockedReason`) instead of guessing from a role: for a request the viewer may not answer
  the cards say why and their controls (Approve, Deny, Edit arguments, Don't ask again, or Send and Skip) are disabled,
  and the header badge, side panel, drawer, composer and status filter say "Waiting for an approver" instead of
  "Waiting for you".
- Two more agent actions decide what somebody else may do with a session another person started:
  `agent.session_view_others` (Read) and `agent.session_manage_others` (Write); continuing a session (a message, a
  run, an answer to its question) asks both. By default every holder of
  `agents` Read / Write has them; a role that holds Tracing or Files but no `agents` level does not reach other
  people's agent sessions through those screens (earlier releases did not look at who started a session there). The
  Access check takes the session's owner and the agent's setting as inputs.
  A refused approval that was asked through a portal names the agent as the resource and the portal apart from it, in the
  audit feed and in the decision lookup.
  Every path to a session's content asks the same question - the session routes, its files (also through the Document
  Store and the client Files API), events, runs, tracing threads and the continuation of a session
  by id in the Responses and chat completions routes, whichever service gate let the token in. A list shows the caller
  only their own sessions when a rule stops them from viewing others', cut in the database before the page (the sessions
  of a deleted agent count as others' too); the Sessions table shows who started each session. The tracing and Files
  lists are read on until the page is full and, for such a caller, report `hasMore` / `nextSkip` instead of a `total`.
  A session that cannot be read is `503`, never an allow; so is an engine outage under a list. An open event stream is
  checked again every minute and ends when the caller may no longer watch it.
- Naming the bucket an agent keeps its session files in is a Files decision about that bucket (`file-bucket.update`);
  the bucket picker lists only the buckets the caller may look at (`file-bucket.get`). A bucket that an agent names is
  a reference of the agent in the resource graph (`agent.attachmentsBucket`), and the policy lists of an agent or a
  bucket show the rules that reach them.
- A reader of Webhooks (`webhooks` Read) sees an endpoint's URL without its query string and userinfo and with every
  path segment longer than eight characters hidden (`https://host/services/T0000/…`); only Admin sees it whole.
- Importing an agent (`POST /agents/import`, `POST /agents/import/document`) that names a session-files bucket asks the
  same Files question as creating or updating one.
- Levels add up in an allow rule: choosing Admin on a service (or the Admin level for every service) also allows Write and
  Read, and Write also allows Read, so a rule that names only `webhooks.admin` lets the person read, change and
  administer webhooks instead of administering what they cannot see. The policy editor shows the included levels and
  says so; the rule that is stored and shown lists all of them. A deny rule blocks exactly the levels it names. A rule
  written as Cedar text is taken literally and the editor warns when it names a level without the lower ones.
- Webhooks are an administration service: the policy engine is the only authority (Read to look, Admin to change),
  owners and admins hold it by default and everybody else until it is granted. Being a project admin is no longer a
  permission on webhooks by itself; grant **Webhooks** to the people or groups who should manage them. Tenant-wide
  endpoints and other projects' endpoints need the permission in the workspace itself, which an API token never has.
  Every route that changes something (create, edit, delete, test, rotate the secret, redeliver) asks for `webhooks.admin`
  itself, on the dashboard and the client API alike: an allow rule that names only `webhooks.write` no longer lets a
  person change a webhook, and the Webhooks page and the whole receiver address follow the same two questions
  (`webhooks.read` to look, `webhooks.admin` to change), so a deny rule on Write leaves Admin as it is.
- The Document Store's folder view hides the session folders too: in the listing of `<folder>/<agentKey>/` the
  sub-folder of a session that a caller may not view (`agent.session_view_others`) is left out, as its files already
  were. Folders count as entries of the page, which is filled from the following reads; the scope is decided once per
  request. The dashboard and the client Files API answer alike on SQLite and MongoDB.
- Reports (Enterprise) have a row of their own in the permission matrix, `reports` (Read for members by default, and
  it can be switched off by the license), and four actions the policy engine asks report by report, on
  `Report::"<key>"` in its group (`ReportGroup::"usage"`, `"quality"`, `"safety"` or `"infrastructure"`):
  `report.view` and `report.export` (Read), `report.view_all_projects` and `report.view_people` (Admin: owners and
  administrators, or whom a policy grants them). A report is listed when the person may read Reports, may view the
  report and may read the service its data comes from; the summary's figures follow the reports they open. Without
  `report.view_people` the breakdowns, filters and table columns that name people or API tokens are left out and Users
  & Tokens does not open; without `report.view_all_projects` a report shows the active project only. Every CSV download
  is written to the audit log. The policy editor offers reports and report groups, and the Access check takes them.

### People and access

- The IAM center's **Principals** tab is the one place to manage people, service accounts, groups and API tokens:
  invite or create, edit, change the role, disable, delete, group memberships and token rules, with server-side
  search, filters and paging, bulk actions on the current page and filters kept in the address.
- The role of a person can be changed (the owner's role cannot, nobody changes their own, and only an owner or an
  admin grants or removes the admin role). A role change applies to the API at once and to page access within
  half a minute.
- Accounts managed by a directory (LDAP, SSO) keep their name, email and password in the directory and are
  disabled rather than deleted here. A password reset is not offered for them.
- When a directory connection (LDAP, SSO) is set to sync roles, the role of the accounts it signs in is the
  directory's: it is shown as **Managed by your directory** and the server refuses to change it by hand
  (`409 directory_managed`). Their access, projects and groups stay editable. Without a directory connection
  nothing changes.
- Upgrade note, directory role sync: a directory connection saved before this release reads as syncing roles, so
  the first sign-in after the upgrade gives each account the role the directory says (the admin mapping, otherwise
  the connection's default role). A role that was set here by hand and differs from it is replaced, and with an admin
  mapping an admin who is not in it falls to the default role. To keep the roles as they are, switch **Sync role
  from the directory** off in the connection's settings right after the upgrade, before people sign in. The workspace
  owner is never changed. A directory can say only admin or the default role, so with the switch on a person cannot
  be given the project admin role directly (use a group).
- Groups can come from SSO as well as from LDAP. The members of a group that comes from a directory are the
  directory's: adding or removing one is refused (`409 group_directory_managed`) and the group and person drawers
  say where the group comes from. A directory group's grants, projects and policies stay editable.
- "Programmatic user" is now **Service account**.
- A new **My account** page lets every person see their profile, change their own password (local accounts) and
  reach their own API tokens. The API tokens page lists a person's own tokens only; owners and admins manage
  other people's tokens in the IAM center, never above their own level. Editing or revoking a token that is not
  your own is limited to the projects you belong to.
- People who are neither owners nor admins and hold no `iam` permission no longer see the IAM center.
- The Members and Tenant settings pages are removed; their old addresses redirect.
- A portal embedded in another application recognises the people of that application with the same verified-identity
  core as the API's "acting for a user" (see below): the statement the host signs is checked as an identity assertion
  (single use for a portal) and the person is found, linked or created by the shared resolver. The people it creates
  are **external** accounts, described under "Acting for a user".

### Acting for a user (verified identity)

- An application can send a signed statement about the person a call is for in the `X-Cognipeer-User-Token` header,
  next to its API token, or both in the one `Authorization` header as `Bearer <api token>~<user token>` for SDKs that
  can only set an API key (split at the door by `src/lib/iam/combinedCredential.ts`; sending both forms is `400
  invalid_combined_credential`). The call then runs as that person (their access, limits, quotas and name in the logs), capped
  by the token's scope and project; the token stays the actor. Owners and admins set it up per token under **IAM center
  → Principals → API tokens → Acting for users**: issuer, audience, a pinned algorithm (`HS256`, `RS256`, `ES256`), a
  shared secret with key ids, a public key or a key set URL, how the person is found (identity and/or verified email)
  and what to do when nobody matches (nothing, an external account, or a person managed by the identity provider).
- An API token can be flagged `requireUserToken`: it is then only served on behalf of a verified person, and a call without a
  user token is refused (`401 user_token_required`) instead of running as the token's owner. The flag lives on the token
  record (no extra lookup per call), outlives a missing or disabled delegation (the token then refuses everything), is
  passed on to tokens it mints and is refused by endpoints and the AI App Gateway that cannot act for users.
- The workspace owner can never be acted for; an administrator only when the setup allows it, and a refused account is
  left untouched (not linked to the subject, no group changes). A refused call
  is answered `401` (`delegation_not_enabled`, `invalid_assertion`, `expired`, `untrusted_key`, `unknown_principal`,
  `disabled`, `seat_limit`, `conflict`), `403` (`delegation_refused`, `project_not_accessible`) or `503`
  (`delegation_unavailable`), always with a decision id; the token's owner is never the fallback.
- The person must be able to open the token's project themselves, as in the dashboard: a membership of their own or of
  one of their groups (an external person: a delegated group that was given the project), or any project for an
  administrator. Otherwise the call is refused (`project_not_accessible`).
- **External** accounts: people of a host application who are vouched for by a trusted issuer. They cannot sign in to
  the dashboard or hold API tokens, always have the User role, are never added to a project (their access comes from the
  groups they are in) and are left out of member lists and pickers; the IAM center shows them with a badge and a
  counter. Creating one counts toward the licence user limit.
- Groups can follow the statement: with a group map, memberships in groups created for that issuer (never in a local or
  directory group) follow the `groups` claim, and every change is audited.
- Usage rows, request logs, runs and traces record the person as the subject and the application token as the actor, with
  `via: { kind: "delegated", issuer }` where a record has a metadata field. A person's drawer in the IAM center has a new
  **Activity** section.

### MCP server security

- Every MCP server has a **Security** tab, an agent's own servers included: the guardrail on its tool calls, the caller
  headers it passes on, PII protection of its upstream calls and the review of tool definitions.
- **PII protection for MCP upstreams.** With a PII policy chosen, a remote, stdio or OpenAPI server receives tokens such
  as `[EMAIL_ab12cd34]` in place of the values the policy finds, and the caller gets the values back in the result. A
  value gets the same token on every call to the same server, so the upstream can match records. Tools listed under
  *Tools that receive the real values* get the values. The request log keeps the tokens.
- **Tool definition review.** New and changed definitions are scanned for text aimed at the model (hidden characters,
  instructions that override or conceal, requests for local files) and shown with a line diff against the approved
  definition. A decision applies to the definition shown: one that changed in the meantime waits for another look.
- **A guardrail of your own on the server.** The **Security** tab (and the create form) selects one of the
  workspace's guardrails for the server's tool calls, and the guardrail's own mode (enforce, monitor, disabled)
  applies. No guardrail is selected by default. An agent's tool guardrails run around it: on the way in the agent's
  first, then the server's; on the way out the server's first, then the agent's. A guardrail both name in the same
  project runs once.
- **From a template** next to that picker creates a guardrail from one of the templates meant for MCP servers and
  selects it. *MCP server protection* (recommended) checks size limits and private-network URLs in both directions,
  masks credentials and stops instructions hidden in tool results; personal data is left to the server's PII
  protection. *Injection in tool results* and *Private network (SSRF) guard* are offered too.
- With PII protection on, the guardrails judge the real values in both directions; their evaluation logs keep the
  tokens, as the request log does, finding messages included. The reason of a block names the values by their tokens
  too.
- **Definition check guardrail.** A guardrail can also check the tool definitions of a remote, stdio or OpenAPI server
  with its input and tool-result checks (*Tool definition changes* on the **Security** tab; API: `definitionGuardrail:
  { "guardrailKey": "..." }` on the server update, `null` to turn it off). A definition it blocks waits for review,
  an approved one too when the block is new; in monitor mode its findings are only shown. Saving the selection checks
  every tool again; a tool refresh checks new and changed definitions, or every tool once the guardrail has changed.
- API tokens can be limited to some MCP servers (`allowedMcpServerIds`; *MCP servers* on the token form).
- MCP tool calls made by agent runs appear in the server's request log.

### Guardrail templates

- Twelve ready-made templates create a finished guardrail in one step: baseline, credential leak, profanity, KVKK,
  GDPR, payment card, prompt injection, injection in tool results, agent tool safety, MCP server protection, private
  network guard and strict content. None of them needs a model.
- The create guardrail form has a **Start from** section: Blank (the default) or a template, grouped by category. A
  guardrail created from a template starts in monitor mode; switch it to enforce once its findings look right.
- Templates that scan personal data create their PII policy in the project once and reuse it on later applies.
- API: `GET /api/guardrails/templates` lists the catalog with the number of guardrails made from each template;
  `POST /api/guardrails/templates/:key/apply` creates a guardrail (optional `name` and `description`), marked with
  `metadata.template: { key, version }`.

### Console identity for MCP servers and connected agents

- New upstream auth option **Console identity** for remote and OpenAPI MCP servers (`upstreamAuth.type:
  "console_identity"`) and connected agents (`connection.authType: "console_identity"`). No secret is stored: every
  call carries `Authorization: Bearer <token>`, an RS256 JWT (`typ: at+jwt`, five minutes) that Console signs for the
  person behind the call, with `aud` = the server's URL, `sub` = the Console user id, the person's email and name, the SSO
  subject (`idp`, `idp_sub`) for an SSO account, `src`, `via` (`session`, `api_token`, `delegated`, `trigger`) and
  `act` (the calling agent). Trigger runs act for the trigger's accountable person; a call with nobody behind it
  (public MCP / A2A, internal actors), or for an unknown or disabled account, is refused before anything is sent. A
  turn that continues after an approval or an answer keeps calling for the person the turn is for, not the approver.
- One RSA key per workspace (`iam_meta`, private half encrypted), created when the option is first saved. Public key set
  and discovery document, without a token: `GET /api/public/identity/{tenantId}/.well-known/jwks.json` and
  `.../openid-configuration`; the issuer is built from `APP_URL`. The create and settings screens show the issuer and
  key set URL. See `docs/console/guide/govern/iam/console-identity` in the docs.
- Agent manifests that embed MCP servers keep `console_identity` as their auth shape; importing one asks for no credential.
- Updating an MCP server with settings its source cannot take (Console identity on an npx / uvx, internal or composite
  server) answers `400` instead of `500`.

### Portals (Enterprise)

- Opening a portal and running an agent through it are decided by the policy engine. A portal's access list is its
  built-in policy; custom deny rules can block on top of it. A refusal shows a reference code on the portal's error
  page and in the **Access check**. If the engine cannot decide, the portal fails closed.
- A portal can list the **networks** it may be used from; built-in rules refuse every other address, for opening the
  portal, running its agents and answering its approvals (people using the embedded chat and administrators trying
  the portal included). The form checks your own address before you save.
- Workspace owners and admins can open a portal as a **test** without being on its access list (marked, recorded in the
  audit log, left out of the statistics, still bound by the network restriction), and **view as** a person or a group to
  see whether they could open a portal and which agents they could run. The Access check accepts a group for these.
- A portal that is embedded in another application can take every person the application verified
  (`access.embedded`), instead of requiring them to be on the access list.

### Search and display

- Pickers and lists in the IAM center search Turkish names the way people type them: `istanbul` finds `İstanbul`,
  and the Turkish letters I, İ, ı and i match each other. The page language follows the locale.
- Portal pages stay readable on dark portal themes.
- The Settings gear opens Projects again. Data retention was missing from the Settings order, so it was listed
  first and the gear opened it (an upgrade page on Community) for tenant admins.
- The menu keeps services and settings apart. Config Management, Automations (now **Background jobs**) and Cluster
  moved from the services launcher into **Settings**, which is grouped into Workspace, Identity & access, Governance
  and Platform; the launcher no longer shows an empty Admin tab. Alerts stays a service; its shared channel library is
  labelled **Notification channels**, and the IAM center's Audit tab (denials and policy changes) is now
  **Authorization log**.

### Overview and empty states

- The Overview shows a number only to someone who can read its service, so a person without access sees no tile
  instead of a zero. The tiles are Agent sessions, Tokens, Models and Vector indexes. "API Requests" counted agent
  sessions, and "Active Sessions" could count at most the 10 most recent ones. The session and token lines come from
  the daily series the API already returns; they were placeholder curves before.
- "Get started" ticks its steps from what the project already has: an LLM, knowledge (an embedding model and a vector
  index, optional) and the first agent session. It offers only steps whose service the person can open and whose
  progress they can read. It disappears once the required steps are done, and "Hide" removes it in this browser.
- "Activity" is now "Recent agent sessions". Each row opens its session and shows the duration and tokens instead of
  an API path.
- The counts moved onto the service cards ("4 LLM · 0 embedding", "12 indexes", "1,240 sessions"). "Top resources"
  and the plan badges are gone, and "Recently opened" lists the services visited last.
- The subtitle names the project and the period the numbers cover. The Alerts link shows only to people who can open
  Alerts.
- Enterprise: the person's own sections come first, and the dashboards grid moves to the end. The grid card is left out
  when the person has no dashboard, and the health card is left out while no entity has reported anything.
- Vector: with no provider in the project, the empty state says why. Someone who can write to Vector gets "Add vector
  provider" (a full-screen form); the index form opens with the new provider selected.
- In a two-column row, a card left alone takes the whole row.

### Create what a form needs, in place

- A picker whose list is empty, or missing what you need, offers to create it over the form and selects the result,
  instead of a link that leaves the unsaved form: "Add model" when creating an agent; "New knowledge engine", "New
  guardrail", "New PII policy", "New memory store" and "New tool" on the agent's Build tab; "Add embedding model",
  "Add provider" and "Create index" in the Knowledge Engine create form. A new guardrail is attached with the hooks
  it declares and starts in monitor mode, which the list says.
- Each action shows only to someone who can write to that service; everyone else reads one line saying who can add it.
- A Knowledge Engine module created from its page opens on the Documents tab.
- With forms stacked, Escape closes only the top one (it used to close all of them).
- "Add provider" in the model form (Model Hub's "Enter custom model", and "Add model" inside another form) opens the
  provider form over the model form and comes back to it with the new provider selected. From Model Hub's custom model
  form it used to close the form and open the catalog.
- Vector's "Create index" (header and empty list) shows only to someone who can write to Vector; anyone else reads who
  creates indexes.

### Agent page: Build, Overview and Ship

- **Build** lists its sections in a fixed order — Essentials (General, Prompt), Capabilities (Delegation, Skills,
  Memory, Files, Sandbox, Client tools), Behavior (Approvals & questions, Callback & budget, Runtime, Variables,
  Structured output) — with a sticky index beside them on wide screens. The index marks a section that differs from
  the published version (●) and one the agent does not use (○), follows the page as it scrolls, and jumps to the parts
  of General (Knowledge Engine, Guardrails, PII protection, Tools).
- A section the agent does not use is one line, "Not set", with **Set up** to open it. A link to such a section opens
  it. Sections that differ from the published version or hold unsaved edits always stay open.
- The save bar says how many sections have **unsaved changes** and which ones, and offers **Discard** (asks first,
  then reloads the saved draft). Opening a tab no longer scrolls past the header to its first section.
- The header shows **Draft · N changes** while the saved draft differs from the published version. Compare, Update
  from file and Export moved into a **⋯** menu.
- **Overview** opens with **Needs attention** when there is something to act on: changes not published (or nothing
  published yet), tools that failed, runs that ended in an error, references that no longer resolve — each with a
  button to where it is fixed. A right column shows **Where it runs** (API, A2A, triggers and the portals, channels and
  voice models that use the agent) and **Uses and used by**, which used to sit at the bottom of the page.
- **Ship** opens with a summary: the published version and its date, what publishing would change, where the agent
  runs, and Compare and Publish. Its version history lists five versions per page; the two picked for Compare stay
  picked across pages and are named above the list.
- A section lays out by the width it gets rather than the window's: below 60rem its heading goes above its fields. The
  per-tool approvals table no longer runs out of its section — its columns take what they need, tool names wrap
  between words, and on a narrow screen the table scrolls inside the section.

### Narrow windows, tablets and phones

- The top bar keeps every control on screen. From about 1090px down, search and the services launcher show only their
  icons, and the name and plan beside the avatar show from 1200px. At about 820px the theme, docs and account buttons
  used to be past the right edge, so the account menu could not be opened.
- A page header's buttons and filters wrap at the header's width instead of running past the edge.
- Overview: Health and Active incidents (and Recent sessions and Resources) stack on a narrow screen instead of
  squeezing side by side, and the four numbers stay on one row on a tablet and make two rows of two on a phone.
- On a phone, stat cards sit two to a row. Table columns keep a readable width and the table scrolls sideways in its
  frame, instead of every column squeezing until text broke a letter a line. A name beside its badges wraps inside its
  column instead of running under the next one.
- Full-screen forms on a phone: the header grows with its subtitle (the title was pushed off the top), the Escape hint
  is left out, and the footer's buttons wrap to a second row (Cancel was out of sight).
- Detail pages (a portal, a provider, a connector, an incident and the others with a back button): when the buttons
  beside the title don't fit, they move under it. On a phone the title had been squeezed to nothing and the buttons
  ran past the edge.
- A model's page on a phone: its columns stack at the width of the screen (a long curl example had pushed every card
  past the right edge), and the buttons go under the name instead of squeezing the badges into a narrow column.
- Sandbox overview: By state and Recent sandboxes stack on a narrow screen and the list scrolls in its card.
  Telephony: the test call's fields stack on a phone, and the public URL ends in an ellipsis (copy button beside it)
  instead of being cut off.
- In a phone's browser the dashboard fits the visible screen: the browser's bars had covered the bottom of every page
  (the last rows of a list, a form's buttons).

### One left menu

- The icon rail and the second column with the pages of the service in view are one labelled menu that goes step by
  step. Its first level lists Home, Reports, the person's Favorites and every service the person can open under Build,
  Data and Operate (a category with nothing to open is left out). A service with several pages opens a level of its
  own: a way back under the service's name and its pages, filtered as before (Webhooks only with access to Webhooks);
  the page under the service's own name is "All {service}" there (All Agents, not Agents › Agents). A service with one
  page is a plain link, and Settings is a level of its own with its pages by group.
- Reports (enterprise) opens a level with the summary and every report the person may read, under Usage & cost,
  Quality & reliability, Safety & compliance and Infrastructure. With a single report it is a plain link; without the
  reports license, or with nothing to read, there is no Reports row.
- **Favorites**: every service row has a pin (shown on hover or keyboard focus, always on a touch screen), and a
  service's own level has one beside the way back. Favorites is one closed row below Home and Reports, with the number
  pinned: it opens a level of its own that lists them in the order pinned, as links to the service, each with its pin
  shown to take it out again (the last one taken out goes back to the first level). Favorites start empty and are kept
  in the browser, in the store the icon rail used (services pinned there come back); a service the person can no
  longer open is left out.
- The menu opens at the level of the page in view, and the first level names that page next to its service
  ("Agents  Tools ›"). One row is marked as the page in view.
- With seven services or fewer the first level is one plain list, without categories.
- "Collapse menu" turns it into an icon strip (Home, Reports, a Favorites button that lists them in a menu, then every
  service) that still shows the pages of the service in view; the browser remembers it.
- The top bar is the logo, the project, a wide search and the account menu. The Services launcher, the portals, theme
  and docs buttons are gone: the services are in the left menu, the theme and the person's portals in the account menu,
  the docs under Help at the bottom of the left menu.
- On a phone the menu button opens this same menu in a drawer, in place of the old one with Browse all services,
  Pinned and Recent, with rows sized for a finger. Following a link closes it; moving between levels does not. A
  tapped row does not stay highlighted (there is no hover on a touch screen).
- On a narrow window or a tablet (992px and below) the menu starts as the icon strip, whatever was chosen on a wide
  screen, so the page keeps its width; opening it there lasts for the visit.
- Service names, addresses and the ⌘K search are unchanged. `SIDEBAR_STYLE` in `sidebarNav.ts` brings back the nested
  style (folding categories, the pages of the service in view under it); `SIDEBAR_NAV` switches back to the rail and
  the sub-nav. Both are kept.

### A simpler home page

- The home is where a person starts, not a report. Each block is there only when it has something to show: the first
  steps of a new project (until they are done), what needs attention now (open incidents; in Enterprise also entity
  health over the last 24 hours, only while something is critical, warning or degraded), "Pick up where you left off"
  (the services this browser opened last and the project's latest agent sessions) and "Your services" (the recently
  opened first, at most six, with their counts or what they are for; the others are in the menu).
- The stat tiles, the date range, the "Deploy model" button, Resources and the pinned services are gone from it, and
  in Enterprise the key metrics and the grid of report cards too: numbers over time are in Reports, the docs under
  Help in the menu. The greeting names the project the page is about.

### Entity health and alerting

- Agents, models, tools, MCP servers and knowledge bases now write **5-minute health rollups** (`entity_metrics`, kept
  for `ENTITY_METRICS_RETENTION_DAYS`, 45 days by default; every node buffers increments and flushes them every
  `ENTITY_METRICS_FLUSH_MS`, 30 seconds). They feed the new agent health views, the alert engine and the Prometheus
  export. New settings: `ENTITY_METRICS_FLUSH_MS`, `ENTITY_METRICS_RETENTION_DAYS`, `ENTITY_METRICS_MAX_BUFFERED_ROWS`,
  `ENTITY_METRICS_MAX_BUFFERED_ROWS_PER_TENANT`, `TRACING_STALE_SESSION_MINUTES`, `TRACING_FINALIZER_INTERVAL_MS` and
  `ALERT_CHANNEL_TIMEOUT_MS` (see [Configuration](docs/guide/configuration.md#entity-health-alerting)).
- **Agent health.** **Agents** lists every agent with sessions, error rate, p95 duration, tool errors and cost against
  the period before, and an alert badge (Firing, Pending, OK, **No alert rule**, Unknown). An agent opens a health panel
  with charts, version and incident markers and a link to its failing sessions. New API:
  `GET /api/tracing/agents/health` and `GET /api/tracing/agents/:agentName/health`.
- **Per-entity alert rules.** Alert rules cover agents, models, knowledge bases, MCP servers and tools (the Agents and
  Tools modules are new). One rule watches all entities of a type or selected ones, and each entity has its own state,
  incident and notifications. 26 new metrics, for example `agent_error_rate`, `agent_p95_duration_ms`,
  `model_p95_latency_ms`, `kb_empty_result_rate`, `tool_error_rate`. Condition types: threshold and absence ("stopped
  sending traffic") in every edition; baseline and SLO burn are Enterprise (`402` without the licence). A rule can hold
  a condition for a number of minutes, has a cooldown and optional reminders, resolves on its own after two clean
  evaluation windows, and derives its severity from the breach. **Preview now** shows what a rule would do without
  sending anything.
- **Channels.** Email, webhook (signed with `x-cognipeer-signature`), Slack, Microsoft Teams and PagerDuty (Events API
  v2, deduplicated per rule and entity, resolved on recovery). Webhook and chat URLs, signing secrets and PagerDuty keys
  are stored encrypted and shown masked; webhook, Slack and Teams URLs must be `https` and public. **Send test** is
  limited to 5 per minute per user and 20 per minute per project.
- **Incidents** show a count per status, filter by severity, module, rule and entity, can be assigned and updated in bulk
  (up to 100), name the people involved, and carry a context captured when the alert fired: the agent version that
  changed, the most common errors, a link to the failing sessions and, with Enterprise, related models and tools that
  also deviated. New API reference: [Alerts API](docs/api/alerts.md).
- **Webhook subscriptions** can subscribe to `alert.fired` and `alert.resolved`.
- **Session status** is now decided the same way on every ingest path. A status the client sends is final (a late error
  event no longer flips it, though it still counts as an error event); when none is sent it is derived from the error
  events. A batch without `status` used to be stored as `unknown` and a stream `/end` without `status` as `success`;
  both are now `error` when an event failed and `success` otherwise. **OTLP** sessions stay `in_progress` until the
  request carrying the root span arrives (they used to be `success` or `error` from their first batch), and a session
  whose root span never arrives is closed after 10 minutes without activity. A session that never reports an end is
  marked **`abandoned`** after `TRACING_STALE_SESSION_MINUTES` (6 hours); an abandoned session is not an error. Starting
  a stream session again resets an earlier explicit status.
- Health counters of externally traced agents are booked at the event time clamped into 3 hours before to 5 minutes after
  the arrival; events older than 24 hours are not counted. A session is counted once, when it reaches a final status.
  A run that pauses for a person or for the calling app (`paused`) is counted when it finishes or is closed, with the
  tokens and cost of all of its parts and a duration that leaves out the waiting.
- **Prometheus** (`GET /api/metrics`): `console_tracing_input_tokens_total` and `console_tracing_output_tokens_total` are
  renamed `console_tracing_input_tokens_24h` and `console_tracing_output_tokens_24h` (they are 24-hour gauges, not
  counters); `console_tracing_sessions_total` has the statuses `success`, `error` and `abandoned` and counts the sessions
  that finished in the last 24 hours; `console_tracing_agents_total` counts the agents active in the last 24 hours;
  `console_entity_requests_24h` and `console_entity_errors_24h` are new. Update dashboards that use the old names.
- Existing alert rules keep working: the module-wide metrics they use (`error_rate`, `avg_latency_ms`, `mcp_error_rate`,
  `rag_total_queries`, the `aegis_*` guardrail metrics and the others) stay evaluable with their scope and their email
  channel, and are no longer offered for new rules. Every rule now has a per-entity state, so a breach that was
  already ongoing at the upgrade does not re-fire inside the old cooldown; incidents the previous engine had opened
  stay open until you close them. Per-entity rules judge whole 5-minute buckets that are at least one flush interval
  old, so an alert fires about 0.5 to 6.5 minutes after the data arrived, plus the hold time.
- **Incident inbox.** **Incidents** has a summary (open and acknowledged incidents, incidents fired and resolved, and the
  median times to acknowledge and to resolve over 24 hours, 7 or 30 days), search over rule, entity and metric, assignee
  and snooze filters, sorting, grouping by rule or entity, built-in and saved views, a preview beside the list, keyboard
  shortcuts and live updates. Bulk actions add **Reopen**, **Assign…** and **Snooze…**. **Snooze** holds back the
  reminders of one incident for up to 30 days. The incident page lists every notification attempt per channel (kept 30
  days), the same rule's incidents on the same entity in the last 30 days, the rule's runbook, and how often the incident
  was reopened. Entities link to their console pages for every entity type that has one.
- **Rule insights.** The rule list counts each rule's fires over 7 days with a sparkline, marks noisy rules (10 or more
  fires), shows rules without data, and can be searched, filtered by status and owner, and sorted. A rule can be
  **muted** for up to 30 days: it keeps evaluating and opening incidents, but its channels are not notified (webhook
  subscriptions still are). **Backtest** replays a threshold or absence rule on a per-entity metric over the last 7 days
  and suggests a threshold when it would have been noisy. A rule can link a **runbook**.
- **Shared channels.** **Alerts & Incidents → Channels** keeps notification channels once for the whole workspace. Rules
  reference them, so a changed destination applies to every rule that uses it. Owners and admins manage and test them.
- New API: `POST /api/alerts/rules/:ruleId/mute`, `POST /api/alerts/rules/backtest`, `POST /api/alerts/entities/links`,
  the channel library under `/api/alerts/channels/library`, `GET /api/alerts/incidents/stats`,
  `GET /api/alerts/incidents/:incidentId/deliveries` and `GET /api/alerts/incidents/:incidentId/similar`. The rule list
  takes filters, a sort and `include=stats`; the incident list takes `q`, `assignee`, `snoozed`, `updatedAfter` and
  `sort` and returns `serverTime`; incidents can be snoozed (`snoozedUntil`), and bulk updates can reopen, assign,
  snooze and unsnooze. See [Alerts API](docs/api/alerts.md) and [Incidents API](docs/api/incidents.md).
- **Alert rule templates.** **Alerts → Templates** is a catalog of 26 recommended rules in six categories (errors,
  latency, traffic, cost, quality, safety): pick the ones a project needs, or customise one in the rule form first.
  Five of them are the **default set**: error-rate rules that watch every agent, model, knowledge base, MCP server and
  tool of a project (above 20%, or 30% for MCP servers and tools, over 30 minutes with at least 20 requests and a
  10-minute hold). A new project gets the default set enabled unless its creator opts out (`defaultAlertRules: false`),
  and a new workspace gets it on its Default Project; `ALERT_DEFAULT_RULES_ON_CREATE=false` turns that default off. The
  baseline and error-budget templates need Enterprise. New API: `GET`/`POST /api/alerts/templates`, `templateKey` on
  `POST /api/alerts/rules`; the client API adds the default set to a project it creates only with
  `defaultAlertRules: true`. Rules added from a template carry a `template` mark.
- **Project admins as recipients.** An email channel can set `audience: "project_admins"`: each notification then also
  goes to the admins of the rule's project, looked up when it is sent. With no project admin it falls back to the
  workspace owners and admins. The default rules use it.
- **Deleting a project** now deletes its alert rules, so they no longer evaluate and notify under "Unknown Project", and
  closes its open incidents. Its alert history is kept.

### Crawler throughput

- A crawler's **Max concurrency** (`http.maxConcurrency`, 1–16) now applies to the whole run. Fetches run as a sliding
  pool that refills as each one finishes, instead of in fixed batches that waited for the slowest URL. Fetching goes on
  while earlier pages are still being saved, and pages are saved and ingested into the Knowledge Engine with the same
  concurrency, instead of one at a time. On a 100-page test site with one slow page in twenty, a run at concurrency 16
  takes 5 s instead of 36 s.
- `maxPages` is a hard cap: a run returns at most that many pages, and downloaded files count toward it as documented.
- Knowledge Engine document and chunk totals are now updated atomically, so concurrent ingests into one module no
  longer overwrite each other's counts.

### Agent tests on the draft or a chosen version

- An Evaluation suite on an **agent target** and a Red Team scan of an **agent campaign** can test the agent's **draft**
  or any **published version**, not only the published one. The target or the campaign keeps a default (`agentVersion`:
  the published version, a version number or `"draft"`), and one run can ask for another (`agentVersion` on the
  dashboard, `agent_version` on the client API). See
  [Choosing the agent version for a test](docs/guide/evaluation-and-analysis.md#choosing-the-agent-version-for-a-test).
- Every run records what answered (`agentRevision`, `agent_revision` on the client API): the version the published one
  resolved to when the run started, or the draft, with a fingerprint and `draftChanged` when the draft was saved during
  the run. The agent's name carries that version on targets, campaigns, runs and comparisons.
- A suite or a campaign runs once at a time per version (a second start is `409`); different versions run side by side.
  A campaign with an enabled schedule cannot default to the draft, and the EU AI Act compliance report leaves draft
  scans out.
- A pinned version chosen when a target is created is now stored. Before, it was dropped on every database (on
  MongoDB only editing the target stored it, on SQLite not even that), so the target ran the published version.
- **A PATCH changes only what it is sent.** On MongoDB, a PATCH of an evaluation suite, a red-team campaign or a custom
  probe stored `null` for every field it left out; now only an explicit `null` clears a field that may be
  empty. A custom-probe PATCH without `detectors` keeps the stored detectors instead of resetting them. Moving a target
  or a campaign to another agent without a version drops its pinned version.

### Knowledge base access control

- A knowledge base can decide who reads each of its documents. [Access control](docs/guide/rag.md#access-control) is
  off by default and switched on per knowledge base (`access.enabled` on the module; changing `access` needs Knowledge
  Engine `admin`). A knowledge base that leaves it off, its documents and its API behave as before, and switching it on
  hides nothing by itself: the top level stays open to everyone until its permissions are changed.
- Documents can be put in **folders**, with access control on or off: an ingest takes a `folderId`, or a `folderPath`
  that is created as needed, and dashboard routes create, rename, move and delete folders and move documents. With
  access control on, only the knowledge base's administrators change folders and move documents.
- Permissions are set on the knowledge base, a folder or a document, for everyone, people, groups, e-mail addresses,
  API tokens, and the people and groups of an external directory (`GET` and `PUT /rag/modules/:key/acl`, or `acl` on
  an ingest, with Knowledge Engine `admin`). A folder's permissions apply to what it holds unless an item sets its own.
- Reads follow the permissions of the person asking: the query, search and answer endpoints, the client API, agent
  knowledge tools, the knowledge base MCP tools, and document detail, content, lines and export. A document the caller
  may not read is left out of lists and answers `404`, like a missing one.
- A call with no person behind it, such as an API token or a trigger, reads the documents open to everyone and those
  granted to its token; a delegated call reads what the person it acts for may read. A flow's agent steps, and the tools
  they call, read as no one in particular; the flow editor's playground reads as the person at the screen. A reminder
  that an agent sets wakes reading no more than the turn that set it: one set by a flow's agent step, in a shared
  channel, or in a turn that someone else continued reads as no one.
- The administrators of a knowledge base read every document, unless the knowledge base turns that off
  (`access.adminBypass: false`). The management views always show them every document, so they can set permissions.
  `GET /rag/modules/:key/access/explain` tells them whether a person of the project can read a document, and which
  permission decides.
- [External directories](docs/guide/rag.md#external-directories) map the people and groups of another system to
  console people. A person is matched by e-mail address (against the directory's e-mail, then its sign-in name) or by
  another field, such as the person's external id or a directory attribute; a console group whose external id is a
  directory group's id stands for that group, and a person can also be linked by hand. Dashboard routes under
  `/rag/identity` list and edit the directories, their people and the links.
- What is left behind by work that used documents not open to everyone is shown in full only to the person who asked
  and the administrators of those knowledge bases: sessions, background runs, reminders, traces, model logs, and
  evaluation, red-team and analysis results. Others see such a row without its content, opening it answers `403`
  (`session_restricted`), and only those people answer its pending approvals. With `adminBypass: false` it is the
  person who asked alone, and an API token never counts as an administrator. Snapshots leave such sessions out, and
  the EU AI Act compliance report leaves out such red-team attempts.
- While an agent works with such documents, it writes no memory that other people share.
- An evaluation run on a RAG target reads as the person who started it. Generating a dataset from a knowledge base
  uses only documents open to everyone.
- A module with access control is listed without `totalDocuments` and `totalChunks` for a caller whose reads are
  checked (an API token always is); the console shows `—` for them.
- A crawler sends pages into a knowledge base with access control only when one of its administrators sets the crawler
  up (`403 kb_access_controlled` otherwise). There a page replaces only a page the same crawler sent.
- The stored files and the vector index of a knowledge base with access control are read through the knowledge base.
  The file routes serve its files, and the vector routes query and copy its index, only to its administrators while
  the admin exception is on, and never to an API token; anyone else gets `404` for a file and
  `403 kb_access_controlled` for the index. Another knowledge base cannot be put on that index.
- **Screens.** The Documents tab of a knowledge base lists folders and documents together, with a path bar, creating,
  renaming, moving and deleting folders, moving documents, and a search across folders that shows where each match is.
  An Access column shows who can read each folder and document. A full-screen permission editor sets the permissions
  of the knowledge base, a folder or a document, its own or inherited, for people, groups, API tokens, e-mail
  addresses and connected directories, and shows the permissions a connector brings read-only.
- An **Access** tab for the knowledge base's administrators switches access control and the admin exception, sets the
  default access, and shows the counts, what nobody can read, the directories in use, and whether a person can read a
  document and why. The page header shows them whether access control is on.
- A member sees a folder they cannot read only as part of the path to one they can (`pathOnly` in the folder list).
- Readers no longer see write controls on the knowledge base page. With access control on, changes to the folder
  structure, import and export are for its administrators.
- New dashboard reads behind these screens, all with Knowledge Engine `admin`: `GET /rag/modules/:key/access/summary`,
  `POST /rag/modules/:key/access/nodes`, `POST /rag/modules/:key/access/audience`,
  `GET /rag/modules/:key/access/principals`, `GET /rag/identity/console-people`,
  `GET /rag/identity/domains/:domainKey/people`, `…/groups` and `…/links`, and
  `POST /rag/identity/domains/:domainKey/preview`. See [Views of the Access
  tab](docs/guide/rag.md#views-of-the-access-tab).

### Knowledge base access control from connectors (Enterprise)

- A SharePoint source can bring the permissions of its files (**Read permissions**, off by default, on an app-only
  connection). Its libraries and folders become folders of the knowledge base with their own permissions, and the
  people and named groups of the directory come along, each source with its own directory, matched to console people
  by e-mail address or sign-in name. SharePoint's Everyone groups stand for the directory's members, not its guests.
- A file whose permissions cannot be read is open only to the administrators until a later run reads them. A change
  of permissions alone is picked up by the full listing that such a source makes once a day. Permissions given to
  SharePoint site groups are not followed yet.
- A source that sends the permissions of its files into a knowledge base with access control needs no confirmation. One
  that sends none, that stops sending them, or whose knowledge base has access control off (which keeps the permissions
  without applying them) first asks to confirm that everyone with access to the knowledge base will see every document
  it adds (`aclAcknowledged`, once); the sources list marks a source whose permissions are not applied. Switching a
  knowledge base's access control off later asks nothing: its sources go on adding documents, with their permissions
  kept and not applied until it is switched back on, and the sources list marks them.
- A connector with a source that sends permissions into a knowledge base with access control offers agents none of its
  read actions and not its MCP server, and flows none of its read nodes, since its own account reads every file. Its
  other actions stay and still ask before they run, and the connector's **Tools** tab says why. A flow that already
  holds such a read node fails that step with `connector_reads_off`. Its tools follow when that knowledge base's access
  control is switched on or off, or the knowledge base is deleted.
- In Slack and Teams an agent reads only knowledge open to everyone when it answers in a shared channel, what the
  person may read in a direct message, and as no one with the identity mode **none**.
- A portal's conversation history lists a conversation that used documents not open to everyone without its title;
  only the person who started it and the administrators of those knowledge bases can open it.
- A connector whose source reads permissions has a **People** tab: the directory's users and groups, the console
  person or group each one is matched to and how (by which rule or by a link), and the links made by hand, with
  **Link…** for someone no rule matches. A full-screen form sets whether permissions are read, up to 8 matching rules
  in order and group matching by external id, and previews what the rules match before they are saved
  (`GET` and `PUT /connectors/:id/sources/:sourceId/identity`).
