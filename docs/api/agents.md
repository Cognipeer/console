# Agents API

Manage and invoke AI agents via the client API. Agents combine a model, system prompt, tools, guardrails, and Knowledge Engine modules into a single deployable unit.

## List Agents

```
GET /api/client/v1/agents
```

### Query Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `status` | string | No | Filter by status: `active`, `inactive`, `draft` |

### Response

```json
{
  "agents": [
    {
      "key": "support-bot",
      "name": "Support Bot",
      "description": "Customer support agent",
      "config": {
        "modelKey": "gpt-4o",
        "temperature": 0.7,
        "topP": 1,
        "maxTokens": 4096
      },
      "status": "active",
      "createdAt": "2026-01-15T10:00:00.000Z"
    }
  ]
}
```

## Get Agent

```
GET /api/client/v1/agents/:agentKey
```

### Path Parameters

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `agentKey` | string | Yes | Unique agent key |

### Response

```json
{
  "agent": {
    "key": "support-bot",
    "name": "Support Bot",
    "description": "Customer support agent",
    "config": {
      "modelKey": "gpt-4o",
      "temperature": 0.7,
      "topP": 1,
      "maxTokens": 4096,
      "showReasoning": true
    },
    "status": "active",
    "createdAt": "2026-01-15T10:00:00.000Z",
    "variables_schema": null,
    "output_schema": null,
    "attachments": {
      "enabled": true,
      "max_files": 10,
      "max_file_size_mb": 20,
      "allowed_mime_types": [],
      "accepts_images": true,
      "outputs": { "enabled": true, "max_files_per_turn": 10, "max_file_size_mb": 2, "types": ["md", "csv", "txt", "json", "html", "xml", "yaml", "yml"] }
    }
  }
}
```

`variables_schema` and `output_schema` describe the agent as a typed function: the JSON Schema of the [variables](#variables) it takes (`null` when it declares none) and of its structured answer (`null` for a plain-text agent). `attachments` is present when the agent can take files, and its `outputs` says whether the agent can [write files](/guide/session-files#files-the-agent-produces) for the person. `attachments.accepts_images` is `true` only while uploads are on and the bucket can take a file **and** the agent's model reads images, so it is `false` whenever uploads are off. The example shows exactly what the route returns; `models` is added when the agent offers more than one model, and nothing else (the older `experience` block is not part of this response).

## Invoke an agent (Responses API)

An agent is called with the OpenAI Responses format, on the same route as a model:

```
POST /api/client/v1/responses          # models and agents
POST /api/client/v1/agents/responses   # agents only (the same call)
```

`model` names the target. `agent:<key>` is always an agent. A bare name is a **model** of the project first, then an agent of the project, and `404 model_not_found` when it is neither. On `/agents/responses` the name is always an agent key.

Both routes run the agent's **published version** by default (the draft while nothing is published). `"version": 3` pins a published version; `"version": "draft"` runs the draft.

A token needs the Models **or** the Agents service for `/responses`, and then the service of what it names: Agents for an agent, Models for a model (`403 permission_error` otherwise). `/agents/responses` needs Agents.

### Request

```json
{
  "model": "agent:support-bot",
  "input": "How do I reset my password?",
  "previous_response_id": null,
  "version": 3
}
```

### Parameters

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `model` | string | Yes | The agent (`agent:<key>` or its key) or a model key |
| `input` | string \| array | Yes | The user message: a string or Responses input items. The last user message is the turn |
| `previous_response_id` | string | No | The `id` of an earlier response of this agent: continues its session |
| `session_id`, `conversation` | string | No | Continue that session directly (the same as `previous_response_id`) |
| `version` | number \| `"draft"` | No | A published version, or the draft. Anything else is `400 invalid_version`; a version that does not exist is `404 version_not_found` |
| `stream` | boolean | No | Server-Sent Events, see [Streaming](#streaming) |
| `background` | boolean | No | Queue the run and answer `202` at once (also the `X-Cognipeer-Background: true` header). Streamed with `background: true`, a disconnect does not stop the run |
| `service_tier` | string | No | `flex` queues the run in the low-priority [class](/guide/agent-background-execution#run-classes) and waits for it like a plain call. Anything else is the default class |
| `text.format` | object | No | Structured output for this call, see [below](#structured-output) |
| `variables` | object | No | Values for the agent's declared [variables](#variables) (an extension) |
| `metadata` | object | No | Up to 16 string pairs kept on the run |
| `reasoning.effort`, `agent_model` | string | No | Reasoning effort, and one of the agent's additional models. The effort applies to a run that executes in the request (a waited call, a stream); a queued run (`background: true`, `service_tier: "flex"`) uses the agent's own effort |
| `callback_url`, `callback_secret` | string | No | A [callback](/guide/agent-background-execution#callbacks-and-webhooks) for a run that nobody is waiting on |
| `budget` | object \| null | No | Spend budget for the session this request starts: `{ "max_cost_usd": 2, "on_reach": "pause" }`. See [Session budgets](/guide/agent-session-budgets) |
| `runtime_context`, `include_reasoning` | | No | Runtime context for the agent's tools; `false` hides reasoning from the output |
| `Idempotency-Key` (header) | string | No | A retry with the same key returns the stored run instead of starting a second one |

`store` is accepted and ignored (a run is always kept). The agent's own configuration decides `instructions`, `temperature`, `top_p`, `max_output_tokens`, `tools`, `tool_choice`, `parallel_tool_calls` and `truncation`: they are ignored and named in the `X-Cognipeer-Ignored-Params` response header. An input part the agent cannot take (for example `input_audio`) is `400 unsupported_content_part`.

### Input Formats

**Simple string:**

```json
{
  "model": "support-bot",
  "input": "Hello, I need help"
}
```

**Message array:**

```json
{
  "model": "support-bot",
  "input": [
    {
      "role": "user",
      "content": "Hello, I need help"
    }
  ]
}
```

**Structured content array:**

```json
{
  "model": "support-bot",
  "input": [
    {
      "role": "user",
      "content": [
        { "type": "input_text", "text": "Hello, I need help" }
      ]
    }
  ]
}
```

**With files** (`input_file`, `input_image`; see [Session files](/guide/session-files)):

```json
{
  "model": "support-bot",
  "previous_response_id": "resp_64a1b2c3d4e5f6",
  "input": [
    {
      "role": "user",
      "content": [
        { "type": "input_text", "text": "Compare these" },
        { "type": "input_file", "file_data": "data:application/pdf;base64,…", "filename": "a.pdf" },
        { "type": "input_file", "file_url": "https://example.com/report.pdf" },
        { "type": "input_image", "image_url": "https://example.com/cat.png" }
      ]
    }
  ]
}
```

All the `input_text` parts of the last user message are joined with a blank line. An `http(s)` `file_url` or `image_url` is fetched by the server (private addresses are refused) within the agent's size limit, and it has to arrive within the outbound timeout (30 seconds by default, one deadline for the headers and the body together): a file that does not is `400 attachment_unreachable`.

### Response

```json
{
  "id": "resp_6710c3d4e5f6a7b8c9d0e1f2",
  "object": "response",
  "model": "agent:support-bot",
  "output": [
    {
      "type": "message",
      "role": "assistant",
      "content": [
        {
          "type": "output_text",
          "text": "To reset your password, go to Settings > Security..."
        }
      ]
    }
  ],
  "output_text": "To reset your password, go to Settings > Security...",
  "status": "completed",
  "usage": {
    "input_tokens": 12,
    "input_tokens_details": { "cached_tokens": 0 },
    "output_tokens": 45,
    "output_tokens_details": { "reasoning_tokens": 0 },
    "total_tokens": 57
  },
  "created_at": 1709500000,
  "previous_response_id": null,
  "conversation": { "id": "6f1c…" },
  "metadata": {},
  "text": { "format": { "type": "text" } },
  "service_tier": "default",
  "background": false,
  "cognipeer": { "run_id": "run_6710c3d4e5f6a7b8c9d0e1f2", "session_id": "6f1c…" }
}
```

`usage` always carries the two detail objects, `0` when a detail was not reported (`reasoning_tokens` is `0` for an agent run). The `id` is the run's (`resp_<runId>`; the [runs API](/guide/agent-background-execution#the-runs-api) names the same run `run_<runId>`), so every call has its own id. `cognipeer.session_id` is the session to continue.

| `status` | When |
|----------|------|
| `queued` | Accepted, waiting for a worker or its start time |
| `in_progress` | Running |
| `completed` | Finished |
| `incomplete` | A run limit, a cancellation with a partial answer or the session budget ended the turn before a final answer (`stop_reason` and `incomplete_details.reason` say which) |
| `failed` | The run failed (`error`) |
| `cancelled` | The run was [cancelled](#cancelling) |
| `requires_action` | Paused for an approval or an answer, see below |

**HTTP status.** `200` when the response is final (or a replay of one). `202` when the run is still going: the call waited for its [window](/guide/agent-background-execution#the-wait-window) without an answer (`status: "in_progress"`), or `background: true` queued it (`status: "queued"`). The `202` carries `Location` (the run on the runs API) and `Retry-After`. Follow it with:

```
GET  /api/client/v1/responses/{id}          # the Response object, current
POST /api/client/v1/responses/{id}/cancel   # cancel it, answers the Response object
```

(also under `/agents/responses/{id}`). An unknown id is `404 response_not_found` in OpenAI's error envelope; `background` reads back what the request asked for: `true` for a run that was started with `background: true`, streamed or not; a `service_tier: "flex"` call is queued but reads `false`. A body that is not a JSON object is `400 invalid_json`. A waited call whose run was ended elsewhere (the server shut down, the worker was lost) answers `503 agent_run_interrupted`, never a partial answer as if it were final. A finished response is answered `200` by `cancel` with its final object.

### Streaming

`"stream": true` answers with the OpenAI Responses events, `event: <type>` and `data: {…}` each with a `sequence_number`: `response.created`, `response.in_progress`, `response.output_item.added`, `response.content_part.added`, `response.output_text.delta` (the answer as it is written), `response.output_text.done`, `response.content_part.done`, `response.output_item.done`, the `response.reasoning_summary_*` events when the agent shows its reasoning, and one of `response.completed`, `response.incomplete` (also how a cancelled run ends) or `response.failed`; a failure before the stream opens is a normal error: the active-run caps and the agent quota are checked first, so over a limit the answer is a plain JSON `429` with `Retry-After` (30 seconds for the cap, 60 for the quota) and no session is created. A limit reached in the instant between that check and the run's start, and a run that is ended elsewhere (shutdown, lost worker: `agent_run_interrupted`), end the open stream with an `error` event. A `: ping` comment keeps the connection alive. If the reader goes away the run stops, unless the request said `background: true`.

A model target streams the model's own chunks as the same events.

### Models on `/responses`

A request whose `model` is a model of the project is translated to a chat completion and goes through the same gateway as [`/chat/completions`](/guide/inference) (quota, guardrails, routing, usage) and back. It takes `input` (text and image parts; function calls and their outputs), `instructions`, `text.format`, function `tools` and `tool_choice`, `temperature`, `top_p`, `max_output_tokens`, `reasoning.effort`, `metadata` and `stream`. Nothing is stored: `GET /responses/{id}` of it is `404`, and `previous_response_id`, `conversation`, `background` and built-in tool types are `400 unsupported_parameter`.

### Waiting for an approval or an answer

An agent with [approvals & questions](/guide/agent-approvals) can pause. The response then has `status: "requires_action"`, `stop_reason: "requires_action"` and the requests to answer in `required_action`:

```json
{
  "id": "resp_6710c3d4e5f6a7b8c9d0e1f2",
  "object": "response",
  "status": "requires_action",
  "stop_reason": "requires_action",
  "required_action": {
    "type": "agent_actions",
    "actions": [
      { "id": "act_0123456789abcdef01234567", "kind": "tool_approval", "tool_name": "sandbox_exec", "args": { "command": "ls" }, "status": "pending" }
    ]
  }
}
```

Answer with `POST /api/client/v1/agents/sessions/{conversationId}/actions/{actionId}` (the session id is `cognipeer.session_id`; the run's own `POST /agents/runs/{runId}/actions/{actionId}` does the same). An agent that does not use these features never returns this status.

### Variables

An agent can declare **variables**: named, typed values that a caller sends **next to** the message (**Configure → Variables**: a name, a type of `string`, `number`, `integer`, `boolean` or `json`, a label, allowed values, a default, required or not; up to 32 of them). A request sends the values in `variables`, and they are checked **before the model is called**: a missing required value or a wrong type is a `400` and nothing is spent.

- **What the agent sees.** The instructions can use them as <span v-pre>`{{variables.<name>}}`</span>, and the turn also gets them as a `Variables` JSON block after the user message, so the model sees them even if the instructions never mention them. Declared defaults fill what a request leaves out.
- **What the client sees.** `GET /agents/{key}` publishes the declaration as `variables_schema` (a JSON Schema), so n8n, scripts and forms know what to send.
- **What is refused.** A name the agent does not declare, a required value with no default that is missing (an explicit `null` counts as missing), a wrong type (there is no coercion: `integer` needs a whole number) and a value outside the allowed values answer `400 invalid_variables` with every problem in `errors: [{ field, message }]`. Each string is at most 8 KiB and all the variables together at most 32 KiB.

**When to use them.** For runs that a **program** starts, where the caller can send values: the [runs API](/guide/agent-background-execution), `/responses`, [triggers](/guide/agent-triggers) (a schedule with fixed values, a webhook or connector event that maps payload fields), A2A `data` parts, n8n or CI pipelines. The values of a webhook delivery, a connector event or a public A2A caller are external data: they reach the model only in the `Variables` block (closed with a line that says where the data ends), never in the system prompt. The instructions still read the declared defaults and, for a trigger, the values it fixes itself (a value that is not a tag), so a prompt that uses <span v-pre>`{{variables.<name>}}`</span> is not left empty.

**Not in chat.** Chat clients cannot send them. Open WebUI and the other OpenAI-compatible chat clients send only the person's messages: chat completions take `variables` as an extension, but a plain chat client never fills it. On an agent with a **required** variable that has **no default**, every chat message that arrives through the API is therefore refused with `400 invalid_variables`. The Studio playground, portals, evaluation suites and red-team runs send only a message as well: nothing is refused there, defaults still fill the instructions, and a variable without one stays empty. If the agent is also used in chat, keep its variables optional or give each one a default.

**Per turn.** The values belong to the request that carries them, and a session does not remember them:

- the next message is checked on its own, so a required value has to be sent again (or have a default);
- the instructions are rendered again on every turn, from that turn's values over the defaults;
- the `Variables` block is part of the stored user message, so the session history keeps the block of every turn that sent values, and a client that resends the same values on every turn repeats the block there;
- a turn that stops for an [approval or a question](/guide/agent-approvals), or is continued after a [budget](/guide/agent-session-budgets) stop, keeps its own values: nobody has to send them again.

### Structured output

A call can ask for **structured output** instead of free text, in each API's own spelling:

| API | Field |
|-----|-------|
| Responses | `text.format`: `{ "type": "json_schema", "name": "ticket", "schema": {…}, "strict": true }` or `{ "type": "json_object" }` |
| Chat completions | `response_format` (the OpenAI shape); `message.content` is then the JSON text |
| Runs API and triggers | `response_format`: `{ "type": "json_schema", "json_schema": { "name", "schema", "strict" } }` |
| A2A | A `data` artifact with the parsed object |

It replaces the agent's own structured-output setting (**Configure → Output**) for that call. A schema the platform cannot enforce is `400 invalid_response_format`. The parsed object comes back as `output_parsed` (runs API, Responses), or `output_error` when the answer did not validate: the run still succeeded, so check it.

### Sessions

The conversation a response belongs to is a session. Besides the Responses call, it has its own endpoints:

| Endpoint | |
|----------|---|
| `GET /agents/sessions/{conversationId}` | Runtime state: `idle`, `running`, `requires_action` or `budget_paused`; the pending requests; budget and spend |
| `PATCH /agents/sessions/{conversationId}` | Set, raise or remove the [spend budget](/guide/agent-session-budgets); continues a session paused on it |
| `POST /agents/sessions/{conversationId}/cancel` | [Cancel](#cancelling) whatever the session is doing |
| `GET /agents/sessions/{conversationId}/events` | The [event log](/guide/agent-session-events) (poll) |
| `GET /agents/sessions/{conversationId}/events/stream` | The event log as Server-Sent Events, resumable with `Last-Event-ID` |
| `POST /agents/sessions/{conversationId}/actions/{actionId}` | Answer an [approval or question](/guide/agent-approvals) |
| `POST`, `GET /agents/sessions/{conversationId}/files`, `GET …/files/{fileId}/content`, `DELETE …/files/{fileId}` | [Session files](/guide/session-files) |

[Webhooks](/guide/webhooks) (`/webhooks`) notify your service when a session goes idle, needs an answer, reaches its budget or a run finishes. Field names of these endpoints are `snake_case`. The full request and response shapes are in the [OpenAPI spec](/api/openapi).

### Multi-Turn Conversations

Use `previous_response_id` to continue a conversation:

```json
{
  "model": "support-bot",
  "input": "Can you elaborate on the security settings?",
  "previous_response_id": "resp_6710c3d4e5f6a7b8c9d0e1f2"
}
```

The id resolves to the run, and the run to its session, so the history is rebuilt from the session. Ids of the form `resp_<sessionId>` (from earlier releases) still work. A `previous_response_id` of another agent or project is `404`.

## Runs, triggers and cancelling

| | |
|---|---|
| **Runs API** | `POST /agents/{agentKey}/runs` starts a run (async-first, `wait`, `class`, `run_at` / `delay_seconds`, `callback`, `metadata`, `response_format`, `stream`); `GET /agents/runs` lists them, `GET /agents/runs/{runId}` reads one (`?wait=`), `GET /agents/runs/queue` shows the queue, `…/events` and `…/events/stream` follow it, `…/actions/{actionId}` answers it. See [Agent runs](/guide/agent-background-execution). |
| **Triggers** | `…/agents/{agentKey}/triggers` (list, create, get, update, delete, `…/run`, and for webhook and connector triggers `…/webhook/rotate-secret` and `…/deliveries`; for connector triggers also `…/connector/retry`). A trigger's `type` is `schedule`, `once`, `manual`, `webhook` (preset `generic` only; the old `github`, `gitlab` and `azure_devops` presets are gone and refused with `400`) or `connector` (needs the Connectors module). See [Agent triggers](/guide/agent-triggers). |
| **Models** | `GET /models` lists the project's models and its active agents (`agent:<key>`); a token with only the Agents service lists the agents alone. See [Inference](/guide/inference#model-discovery). |
| **A2A** | `POST /a2a/{agentKey}`: `message/send`, `message/stream`, `tasks/get`, `tasks/cancel`, `tasks/resubscribe`. A run that was canceled answers a Task `canceled`, one that failed after it started (the quota refusal, a request that is still pending) a Task `failed` with `metadata.errorType` / `errorCode`; its status message is the run's own public message, the one `tasks/get` and `GET /agents/runs/{id}` read back, so a provider's own error text (its endpoint, deployment or request ids) never reaches the caller; `tasks/cancel` of a task that cannot be canceled is `-32002`. The public route (`/api/public/a2a/{tenantId}/{slug}`) binds a task to its caller: the ids are `run_<runId>.<nonce>` and `<sessionId>.<nonce>`, to be handed back whole (see the OpenAPI description). See [Approvals](/guide/agent-approvals#background-runs-and-a2a) and [Session files](/guide/session-files#files-the-agent-produces). |

### Unknown fields

The bodies of runs, responses and triggers ignore fields they do not define: a misspelled or retired name (`inputs`, `routine`) is not an error, it simply has no effect. Use `variables` for the values a run takes and `triggers` for scheduled, webhook and connector starts. An agent's own `config` is different: a top-level key outside the config shape is dropped when the agent is saved, and never appears in an export.

### Cancelling

One meaning on four routes: `POST /agents/runs/{runId}/cancel`, `POST /agents/sessions/{sessionId}/cancel`, `POST /responses/{id}/cancel` and A2A `tasks/cancel`. A queued or scheduled run is cancelled at once, a running one stops before its next step, a run that waits for an approval is ended and its requests cancelled. Details are in [Agent runs](/guide/agent-background-execution#cancel).

## Exporting and importing agents (dashboard API)

These routes belong to the dashboard API (session authentication, in the active project). They are not on the client API.

| Route | Purpose |
|-------|---------|
| `GET /api/agents/{agentId}/export` | The agent as a manifest. Query: `format` (`json`, the default, or `yaml`), `version` (a published version; without it the draft), `download=1` (as a file) and `include` (`skills`, `prompts`, `mcp`, `tools`, comma-separated, or `all`), which embeds those definitions so that the manifest can be imported into a project that lacks them. Answers `{ format, manifest, content, skippedResources }`. |
| `POST /api/agents/import/document/preview` | Reads a document (`{ content, format? }`) and says what an import would create, reuse or refuse, as `warnings`. Writes nothing. |
| `POST /api/agents/import/document` | Imports it: `content`, `format`, `key`, `name`, `modelKey`, `overwrite` and the choices below. `201` when an agent was created, `200` when one was updated; the answer lists what was `created` and the `warnings`. |

### What an export leaves out

An export never carries credentials. An embedded MCP server or tool keeps its authentication as a type (and a header name) only, environment values are not exported, and the addresses are exported **masked**: a credential in a query value, in the user info, in an argument such as `--api-key=` or in the server addresses of an OpenAPI document is replaced by `••••••`. There is no option to export them in clear. Internal and composite MCP servers are bound to the project's own resources and are listed under `skippedResources` instead of being embedded.

### Importing a document that creates MCP servers

A manifest with embedded MCP servers (`include=mcp`) and a Claude-format document that names MCP servers create the servers the project does not have, unless the choice for a server says `reuse` or `skip`. Choices are `{ "action": "create" | "reuse" | "skip" }` per server: `resources["mcpServers:<key>"]` for a manifest, `mcp["<ref>"]` for a Claude document (`reuse` names the key of an existing server, with `"key"`). A manifest server with no choice is reused when the project already has one with that key and created otherwise; a Claude-format server with no choice is created.

Creating a server through an import asks what creating it anywhere else asks, and everything is checked **before anything is created**, so a refused import leaves no skill, prompt, tool, server or agent behind:

| Status | Body | When |
|--------|------|------|
| 403 | `{ error, type: "mcp_write_required", code: "mcp_write_required", field: "resources" }` | The caller has no write access to `mcp` in the project and the document would create a server. |
| 403 | `{ error }` | The document starts a stdio server as a subprocess of the gateway: admin-level `mcp` permission is needed. |
| 403 | `{ error, type: "sandbox_write_required", code: "sandbox_write_required", field: "stdioConfig" }` | The server runs in a sandbox: write access to Sandbox in the project is needed. |
| 403 | `{ error, type: "mcp_admin_required", code: "mcp_admin_required", field: "internalConfig" }` | A crafted document names a server on the `browser` provider: admin-level `mcp` permission is needed. A document exported from Console never carries one. |
| 503 | `{ error, code: "authorization_unavailable", decisionId }` | The policy engine could not decide. Nothing is created. |

`reuse` and `skip` ask nothing of MCP. The preview reports the same refusals as `warnings` (`mcp_write_required`, `mcp_stdio_subprocess_forbidden`, `mcp_sandbox_write_required`, `mcp_admin_required`) for each server the caller could not create, so a screen can offer reuse or skip instead.

**Masked entries cannot be created.** An embedded MCP server or tool whose address, launch arguments or OpenAPI server addresses were masked when the manifest was exported is refused with `422` (`details.resource` names it, for example `mcpServers:orders`) and nothing is created: reuse an existing one or skip it, then add it with its full address. The preview marks such an entry with `maskedLocator: true` and a `locator_masked` warning, and the import screen offers only reuse or skip for it.

**Choices are checked.** A choice whose `action` is not one the import knows (`create`, `reuse`, `skip`; for skills `map`, `create`, `skip`), a choice map that is not an object and stdio `args` that are not a list of text values answer `400` before anything is read or written (the last used to be `500`). A choice that is `null` means "not chosen".

## Agent Features

Agents configured in the dashboard can include:

| Feature | Description |
|---------|-------------|
| **System Prompt** | Base instructions for the agent |
| **Tools** | Bound tools from the unified tool system or MCP servers |
| **Guardrails** | Input/output validation rules |
| **Knowledge Engine Modules** | Retrieval-augmented generation sources |
| **Temperature / Top-P** | Model parameter overrides |
| **Max Tokens** | Output length limit |
| **Versioning** | Publish and pin specific agent configurations |
| **Templates** | Start from one of 25 ready-made agents instead of an empty one. See [Agent templates](/guide/agent-templates). |

## Errors

| Status | Description |
|--------|-------------|
| 400 | A malformed field (the `code` says which: `invalid_json` for a body that is not a JSON object, `invalid_version`, `attachment_unreachable`), a missing `model` or `input`, or the agent is not active |
| 401 | Invalid API token |
| 402 | The session has reached its spend budget (`budget_reached`) |
| 403 | The token's owner lacks the service the target needs, or may not touch the session (`session_forbidden`) |
| 404 | Agent, run, response or version not found, or `previous_response_id` references another agent's session |
| 409 | Another run is active for the conversation (`agent_run_conflict`), the session waits for an approval or an answer (`pending_action`), or the `Idempotency-Key` belongs to another request (`idempotency_key_conflict`) |
| 429 | The run cap (`agent_run_concurrency_limit`, `Retry-After: 30`), the tenant's spend limit (`spend_limit_exceeded`) or its quota (`agent_quota_exceeded`, `Retry-After: 60`) is used up |
| 500 | Internal error during agent execution |
| 503 | The permission engine could not decide (`authorization_unavailable`), or the run a call waited on was ended elsewhere before it finished (`agent_run_interrupted`, retryable) |

The runs, sessions and triggers APIs answer `{ "error": { "type", "message", "code" } }`; the OpenAI routes use OpenAI's envelope with `param`. The full list for runs is in [Agent runs](/guide/agent-background-execution#errors).
