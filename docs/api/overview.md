# API Reference Overview

Cognipeer Console exposes two HTTP surfaces:

- **Client API** under `/api/client/v1/` for API-token authenticated integrations.
- **Dashboard/Internal API** under `/api/` for JWT-authenticated console features such as incidents and health.

::: tip Machine-readable spec
The full Client API is published as an OpenAPI 3.0 document — see [OpenAPI Specification](./openapi) to download it or generate a client. Direct link: [openapi.yaml](https://docs.cognipeer.com/console/openapi.yaml) (source: `openapi.yaml` in the repository root).
:::

## Base URL

```
https://your-gateway.example.com/api/client/v1
```

## Authentication

All client API endpoints require a Bearer token in the `Authorization` header:

```bash
curl -X POST https://gateway.example.com/api/client/v1/chat/completions \
  -H "Authorization: Bearer cpeer_your_token_here" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4", "messages": [{"role": "user", "content": "Hello"}]}'
```

Tokens are created in the dashboard under **Settings → API Tokens**.

### Acting for a user

An application that signs its own users in can make a call run as one of them. There are two equivalent ways to send the application token together with the signed statement (a JWT) about the person:

```bash
# 1. Two headers
curl https://gateway.example.com/api/client/v1/models \
  -H "Authorization: Bearer cpeer_your_token_here" \
  -H "X-Cognipeer-User-Token: eyJhbGciOiJSUzI1NiIs..."

# 2. One header, for SDKs that only let you set an API key: <api token>~<user token>
curl https://gateway.example.com/api/client/v1/models \
  -H "Authorization: Bearer cpeer_your_token_here~eyJhbGciOiJSUzI1NiIs..."
```

Both are verified identically; sending both at once is refused (`400`, `invalid_combined_credential`). The token must be set up for it first. See [Authentication](/guide/authentication#acting-for-a-user) and [Acting for a user](/guide/authorization#acting-for-a-user-verified-identity).

## Official SDK

If you are integrating from a TypeScript or JavaScript application, use the official [Cognipeer Console SDK](https://cognipeer.github.io/console-sdk/).

- Platform behavior, deployment, and endpoint semantics stay canonical in the Console docs.
- Method names, request helpers, and framework integrations stay canonical in the SDK docs.

For the relationship between the two, see [Using the SDK](/guide/sdk-integration) in this site and the SDK-side [Console API Mapping](https://cognipeer.github.io/console-sdk/api/console-mapping).

## Client API Endpoint Map

| Domain | Base Path | Methods |
|--------|-----------|---------|
| [Chat Completions](./chat-completions) | `/chat/completions` | POST |
| [Embeddings](./embeddings) | `/embeddings` | POST |
| [Moderations](./moderations) | `/moderations` | POST |
| [Audio](./audio) | `/audio/{speech,transcriptions,translations}` | POST |
| [OCR (sync)](./ocr) | `/ocr` | POST |
| [OCR Jobs (async)](./ocr) | `/ocr-jobs`, `/ocr-jobs/:id/*` | GET, POST, PATCH, DELETE |
| [Batches](./batch) | `/batches`, `/batches/:id/{cancel,items,results}` | GET, POST |
| [Spend Report](./spend) | `/spend/report` | GET |
| [Budgets](./spend) | `/budgets`, `/budgets/:id`, `/budgets/status` | GET, POST, PATCH, DELETE |
| [Automations](./automations) | `/automations`, `/automations/:key/{run,pause,resume}` | GET, POST |
| [Crawler](./crawler) | `/crawler/crawlers`, `/crawler/jobs/*`, `/crawler/run` | GET, POST, PATCH, DELETE |
| [Red Team](./redteam) | `/redteam/{probes,campaigns,runs}`, `/redteam/campaigns/:key/scan` | GET, POST |
| [Agents](./agents) | `/agents` | GET |
| [Agent Detail](./agents) | `/agents/:agentKey` | GET |
| [Agent Responses](./agents) | `/responses` | POST |
| [Browsers](./browser) | `/browser/browsers` | GET, POST, PATCH, DELETE |
| [Browser Sessions](./browser) | `/browser/sessions` | GET, POST |
| [Browser Session Events](./browser) | `/browser/sessions/:sessionId/events` | GET |
| [Browser Actions](./browser) | `/browser/sessions/:sessionKey/actions` | POST |
| [Browser Snapshot / Extract / Artifacts](./browser) | `/browser/sessions/:sessionKey/{snapshot,extract,screenshot,pdf}` | GET, POST |
| [MCP Execute](./mcp) | `/mcp/:serverKey/execute` | GET, POST |
| [MCP SSE](./mcp) | `/mcp/:serverKey/sse` | GET |
| [MCP Message](./mcp) | `/mcp/:serverKey/message` | POST |
| [Vector Providers](./vector) | `/vector/providers` | GET, POST |
| [Vector Indexes](./vector) | `/vector/providers/:key/indexes` | GET, POST, PATCH, DELETE |
| [Tracing (Custom)](./tracing) | `/tracing/sessions` | POST |
| [Tracing (OTLP)](./tracing) | `/traces` | POST |
| [Files](./files) | `/files/providers`, `/files/buckets`, `/files/buckets/:bucketKey/objects`, `/files/buckets/:bucketKey/objects/:objectKey` (and `/download`) | GET, POST, DELETE |
| [Guardrails](./guardrails) | `/guardrails/evaluate` | POST |
| [Prompts](./prompts) | `/prompts` | GET, POST |
| [Knowledge Engine](./rag) | `/rag/modules` | GET, POST, DELETE |
| [Memory](./memory) | `/memory/stores` | GET, POST, PATCH, DELETE |
| [Config Groups](./config) | `/config/groups` | GET, POST |
| [Config Group Items](./config) | `/config/groups/:groupKey/items` | GET, POST |
| [Config Item](./config) | `/config/items/:key` | GET, PATCH, DELETE |
| [Config Resolve](./config) | `/config/resolve` | POST |
| [Config Audit](./config) | `/config/items/:key/audit` | GET |
| [Rerankers (list/get)](./reranker) | `/rerankers`, `/rerank/:key` | GET |
| [Rerank (run)](./reranker) | `/rerank/:key` | POST |

## Enterprise Client APIs

These client (token-authenticated) endpoints are part of the **Enterprise** edition and are only available on licensed deployments; they return `403` otherwise. Full request/response details are in the [OpenAPI Specification](./openapi).

| Domain | Base Path | Methods |
|--------|-----------|---------|
| Realtime | `/realtime` (WebSocket), `/realtime/models`, `/realtime/models/:id` | GET (WS), GET, POST, PATCH, DELETE |
| Sandbox (lifecycle) | `/sandbox/sandboxes`, `/sandbox/sandboxes/:id/{exec,code,start,stop,snapshot,fork,files,preview,...}`, `/sandbox/snapshots` | GET, POST, PATCH, DELETE |
| Sandbox (toolbox) | `/sandbox/sandboxes/:id/{fs/*,git/*,sessions/*}` | POST, GET, DELETE |
| MCP Hubs | `/mcp/hubs`, `/mcp/hubs/:hubKey`, `/mcp/hubs/:hubKey/servers` | GET |

## Dashboard And Operational Endpoints

These endpoints are documented here because operators often need them during rollout, but they are **not** part of the `/api/client/v1` customer surface.

| Domain | Base Path | Auth | Methods |
|--------|-----------|------|---------|
| [PII Policies & Scan](./pii) | `/api/pii/*` | Session (license-free) | GET, POST, PATCH, DELETE |
| [Reranker Admin](./reranker) | `/api/reranker/*` | Session | GET, POST, PATCH, DELETE |
| [Browser Admin](./browser) | `/api/browser/*` | Session | GET, POST, PATCH, DELETE |
| [Cluster](./cluster) | `/api/cluster/*` | Session (tenant admin) | GET, PUT, DELETE |
| [Alerts](./alerts) | `/api/alerts/rules`, `/api/alerts/entities`, `/api/alerts/channels/test`, `/api/alerts/history` | JWT session | GET, POST, PUT, PATCH, DELETE |
| [Incidents](./incidents) | `/api/alerts/incidents` | JWT session | GET, PATCH, POST |
| [Agent Health](./tracing#agent-health) | `/api/tracing/agents/health`, `/api/tracing/agents/:agentName/health` | JWT session | GET |
| [Health](./health) | `/api/health/live`, `/api/health/ready` | Public | GET |

## Request Format

- Content-Type: `application/json` (except file uploads)
- Max body size: configurable via `NEXT_BODY_SIZE_LIMIT` (default 10MB). The public JSON routes that take a few short fields have a lower limit of their own and answer a larger body with `413` before it is read: `POST /api/auth/login`, `/api/auth/register`, `/api/auth/forgot-password`, `/api/auth/reset-password`, `/api/auth/sso/session` and the portal `embed/session` exchange accept up to 64 KB; the public A2A endpoint (`POST /api/public/a2a/...`) accepts up to `MCP_PUBLIC_BODY_LIMIT_BYTES` (1 MB by default). Every other route keeps `NEXT_BODY_SIZE_LIMIT`.
- Request IDs: Include `request_id` in the body for correlation

## Response Format

All responses follow a consistent JSON structure:

**Success:**

```json
{
  "data": { ... },
  "request_id": "req_abc123"
}
```

**Error:**

```json
{
  "error": "Human-readable error message"
}
```

A `403` from the permission gate adds `code`, `service`, `required` and `decisionId` (also in the `X-Decision-Id` header); OpenAI-compatible routes carry them as `error.code` and `error.decision_id`. See [Authorization](/guide/authorization#decision-ids).

## HTTP Status Codes

| Code | Meaning |
|------|---------|
| 200 | Success |
| 201 | Created |
| 400 | Bad request (missing/invalid parameters) |
| 401 | Invalid or missing API token |
| 403 | The token's owner, scope or project does not allow it (`code: "forbidden"`, with a `decisionId`), the route has no authorization declaration (`route_not_declared`), or the feature is not available in the license |
| 404 | Resource not found |
| 409 | Conflict (duplicate resource) |
| 422 | Unprocessable (validation failure) |
| 429 | Rate limit exceeded |
| 500 | Internal server error |
| 503 | Service unavailable (circuit breaker open or shutting down), or authorization could not be decided (`code: "authorization_unavailable"`, with `Retry-After`) |

## Rate Limiting

Requests are rate-limited per token based on the tenant's plan:

| Plan | Request Limit |
|------|---------------|
| FREE | 1,000/month |
| STARTER | 10,000/month |
| PROFESSIONAL | 100,000/month |
| ENTERPRISE | Unlimited |
| ON_PREMISE | Unlimited |

Rate limit headers are included in responses when applicable.

## Quota System

Beyond rate limits, the gateway enforces resource quotas:

- Token budgets (per-request and monthly)
- Vector count limits
- File storage limits
- Tracing session limits

Quota violations return `429` with a descriptive error message.
