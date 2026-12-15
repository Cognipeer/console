# Spend & Budgets API

Cost control for a project: read what was spent (rolled up from the per-model usage logs) and manage budget policies that the quota guard enforces on the live inference, batch, and embedding paths.

All endpoints live under `/api/client/v1` and are authenticated with a `cpeer_` API token:

```
Authorization: Bearer cpeer_…
```

Budgets are stored as quota policies with `limits.budget` set, so a budget created here is enforced by the same guard (`checkBudget`) that protects the sync inference and batch paths. The spend report is the read side — it never enforces anything.

## Spend report

### Get spend report

```http
GET /api/client/v1/spend/report?from=2026-05-01&to=2026-06-01&group_by=day&model=gpt-4o
Authorization: Bearer cpeer_…
```

Rolls the per-model usage logs into totals, a per-model breakdown, and a merged timeseries for the calling token's project.

| Query param | Type | Required | Notes |
|---|---|---|---|
| `from` | ISO date string | no | Window start. Invalid value → 400. |
| `to` | ISO date string | no | Window end. Invalid value → 400. |
| `group_by` | `hour \| day \| month` | no | Timeseries bucket granularity. Defaults to `day`. |
| `model` | string | no | Restrict the report to a single model key. |

#### Response

```json
{
  "object": "spend.report",
  "from": "2026-05-01T00:00:00.000Z",
  "to": "2026-06-01T00:00:00.000Z",
  "group_by": "day",
  "currency": "USD",
  "total_cost": 42.18,
  "total_calls": 1280,
  "total_input_tokens": 980000,
  "total_output_tokens": 210000,
  "total_tokens": 1190000,
  "by_model": [
    {
      "model_key": "gpt-4o",
      "model_name": "GPT-4o",
      "category": "llm",
      "provider_key": "openai",
      "calls": 900,
      "input_tokens": 740000,
      "output_tokens": 160000,
      "total_tokens": 900000,
      "cost": 33.40,
      "currency": "USD"
    }
  ],
  "timeseries": [
    { "period": "2026-05-01T00:00:00.000Z", "calls": 120, "total_tokens": 98000, "cost": 3.41 },
    { "period": "2026-05-02T00:00:00.000Z", "calls": 140, "total_tokens": 102000, "cost": 3.88 }
  ]
}
```

Notes:

- `by_model` is sorted by `cost` descending; models with zero calls in the window are omitted.
- `currency` is taken from the highest-cost model entry (falls back to `USD`).
- `timeseries` points are merged across all models for the same `period` and sorted ascending by period. A `period` is the UTC start of its bucket, as an ISO 8601 instant.
- **History.** The usage logs are deleted after the `telemetry` retention period (90 days by default, see [Data Retention](../guide/data-retention)). Days older than that come from the daily usage rollup, which is kept for the `usage` period (760 days by default), so a window can reach back past the logs. Those days are whole UTC days. With `group_by=hour`, only the days still in the logs are reported. Nothing is capped: both sources are summed in the database.

### Spend by person, agent, department or cost centre

```http
GET /api/client/v1/spend/report?group_by_entity=cost_center&from=2026-05-01&to=2026-06-01
Authorization: Bearer cpeer_…
```

`group_by_entity` switches the response to a breakdown read from the daily usage rollup (`"object": "spend.breakdown"`): `user`, `agent`, `department`, `cost_center`, or a metadata tag, `metadata.<key>`.

`department` and `cost_center` group the spend of people by the department or cost centre set on their profile (administrators set them under **IAM → People**, a CSV import fills them in, and a directory sign-in can fill them from a claim or an attribute). Each row has `department` or `cost_center` (the value), `bucket`, `people` and the usual counters:

```json
{
  "object": "spend.breakdown",
  "group_by_entity": "cost_center",
  "currency": "USD",
  "total_cost": 42.18,
  "breakdown": [
    { "cost_center": "CC-100", "bucket": "value", "people": 12, "requests": 900, "errors": 3, "input_tokens": 740000, "output_tokens": 160000, "total_tokens": 900000, "cost": 33.4 },
    { "cost_center": null, "bucket": "unassigned", "people": 4, "requests": 120, "errors": 0, "input_tokens": 90000, "output_tokens": 20000, "total_tokens": 110000, "cost": 6.1 },
    { "cost_center": null, "bucket": "no_user", "people": 0, "requests": 60, "errors": 1, "input_tokens": 40000, "output_tokens": 10000, "total_tokens": 50000, "cost": 2.68 }
  ]
}
```

- `bucket` is `value` for a department or cost centre that people have, `unassigned` for the spend of people who have none (a person who was deleted counts here), and `no_user` for spend that is not attributed to a person (traffic with no user recorded, such as traffic from before attribution was recorded). The value is `null` for the last two. Rows are sorted by `cost` descending, and `people` counts the people with spend in the row.
- **A person is placed by the value they have now.** The rollup stores only the user id, so moving someone to another department moves their whole past spend with them. Values match case-insensitively.
- The spend is the model spend of the rollup, so the totals reconcile with `group_by_entity=user` for the same window.

## Budgets

A budget is a quota policy with a daily and/or monthly USD spend limit. Use `-1` for a limit value to mean "unlimited".

### Rolling and calendar windows

A budget counts its day and month one of two ways, set with `window`:

- `rolling` (the default): a fixed 24 hour (day) or 30 day (month) window that starts at the first debit after the previous one ended. Budgets created before `window` existed are rolling.
- `calendar`: the local calendar day or month in `time_zone` (an IANA zone, `UTC` by default). The counter starts from zero at local midnight, also across daylight-saving changes.

The window belongs to the limit it was set with. When several policies apply to one caller, a calendar monthly limit from one and a rolling daily limit from another each keep their own period.

A workspace-wide limit still caps what a group budget hands out when the two count in different periods. If a group's daily budget is counted per calendar day and the workspace's daily limit is rolling (or a calendar day in another time zone), both are checked: the group's, held to the workspace amount, in its period, and the workspace's in its own. Spend on either side of midnight cannot pass the workspace limit.

### Alert thresholds and webhooks

`alert_thresholds` are fractions of a limit (`0.8` is 80 %). Each one that spend crosses sends a `spend_budget.threshold_crossed` [webhook](../guide/webhooks) event, and a limit that is reached, or a call refused because it was, sends `spend_budget.limit_reached`. Each event is sent at most once per limit, threshold and period (a calendar day or month, or one rolling window), for the counter that crossed it. Delivery is best effort: it never changes whether a call is allowed. The events carry the domain, window, period, threshold, limit, spend and the user, token, tenant or group whose counter it is, and never any prompt or request content.

### Budget status

```http
GET /api/client/v1/budgets/status?domain=llm&model=gpt-4o&scope=token
Authorization: Bearer cpeer_…
```

Returns current usage versus the configured limits for each window (day / month), keyed the same way enforcement counts spend.

| Query param | Type | Required | Notes |
|---|---|---|---|
| `domain` | enum | no | One of `global, llm, embedding, vector, file, tracing, stt, tts, ocr`. Defaults to `llm`. Invalid value → 400. |
| `model` | string | no | Narrows the counter to a single resource (model) key. |
| `scope` | string | no | `scope=token` narrows the counter to the calling API token. Any other value reports the tenant-level window. |

#### Response

```json
{
  "object": "budget.status",
  "domain": "llm",
  "configured": true,
  "per_day": {
    "limit_usd": 50, "used_usd": 12.40, "remaining_usd": 37.60,
    "window": "calendar", "time_zone": "Europe/Istanbul", "period_id": "2026-11-27",
    "period_start": "2026-11-26T21:00:00.000Z", "resets_at": "2026-11-27T21:00:00.000Z"
  },
  "per_month": {
    "limit_usd": 1000, "used_usd": 312.80, "remaining_usd": 687.20,
    "window": "rolling", "time_zone": null, "period_id": null,
    "period_start": null, "resets_at": "2026-12-20T08:14:00.000Z"
  },
  "alert_thresholds": [0.5, 0.8, 1.0]
}
```

When a window has no configured limit, `limit_usd` and `remaining_usd` are `null` while `used_usd` still reports actual spend. `configured` is `false` when no budget exists for the resolved scope.

`window` says how the window is counted. For a `calendar` window `period_id` is the local day (`YYYY-MM-DD`) or month (`YYYY-MM`) in `time_zone`, `period_start` is where it began and `resets_at` where it ends. For a `rolling` window `resets_at` is the end of the running window, and `null` until the first debit starts one.

### List budgets

```http
GET /api/client/v1/budgets
Authorization: Bearer cpeer_…
```

Returns every quota policy in the project that has a daily or monthly spend limit set (other quota policies are filtered out).

#### Response

```json
{
  "object": "list",
  "data": [
    {
      "id": "665f…",
      "object": "budget",
      "label": "Production LLM cap",
      "description": "Hard monthly ceiling for prod",
      "domain": "llm",
      "scope": "tenant",
      "scope_id": null,
      "project_id": "6650…",
      "daily_limit_usd": 50,
      "monthly_limit_usd": 1000,
      "alert_thresholds": [0.5, 0.8, 1.0],
      "window": "calendar",
      "time_zone": "Europe/Istanbul",
      "enabled": true,
      "priority": 100,
      "created_at": "2026-05-01T09:00:00.000Z",
      "updated_at": "2026-05-10T11:30:00.000Z"
    }
  ]
}
```

### Create budget

```http
POST /api/client/v1/budgets
Authorization: Bearer cpeer_…
Content-Type: application/json
```

Requires an **owner** or **admin** API token (otherwise 403). At least one of `daily_limit_usd` or `monthly_limit_usd` must be supplied.

```json
{
  "label": "Production LLM cap",
  "description": "Hard monthly ceiling for prod",
  "domain": "llm",
  "scope": "tenant",
  "scope_id": null,
  "daily_limit_usd": 50,
  "monthly_limit_usd": 1000,
  "alert_thresholds": [0.5, 0.8, 1.0],
  "priority": 100,
  "enabled": true
}
```

| Field | Type | Required | Notes |
|---|---|---|---|
| `daily_limit_usd` | number | conditional | Daily USD cap. Must be ≥ 0, or `-1` for unlimited. Required if `monthly_limit_usd` is absent. |
| `monthly_limit_usd` | number | conditional | Monthly USD cap. Same rules. Required if `daily_limit_usd` is absent. |
| `domain` | enum | no | One of `global, llm, embedding, vector, file, tracing, stt, tts, ocr`. Defaults to `llm`. |
| `scope` | enum | no | One of `tenant, user, token, resource, provider`. Defaults to `tenant`. |
| `scope_id` | string | no | Identifier the scope binds to (e.g. a token id when `scope=token`). |
| `alert_thresholds` | number[] | no | Fractions of the limit (e.g. `0.8`) at which a [webhook](../guide/webhooks) is sent. At most 10, each above 0 and at most 1; stored sorted and de-duplicated. Non-numeric entries are dropped, a number outside the range returns 400. |
| `window` | enum | no | `rolling` (default) or `calendar`. See [Rolling and calendar windows](#rolling-and-calendar-windows). |
| `time_zone` | string | no | IANA time zone of a `calendar` budget (e.g. `Europe/Istanbul`). Defaults to `UTC`. Ignored for `rolling`. |
| `label` | string | no | Display name. Defaults to `"Budget"`. |
| `description` | string | no | Free-text note. |
| `priority` | number | no | Policy priority. Defaults to `100`. |
| `enabled` | boolean | no | Defaults to `true` (anything other than `false` enables it). |

#### Response

`201 Created` with the budget object (same shape as a list entry).

### Update budget

```http
PATCH /api/client/v1/budgets/:budgetId
Authorization: Bearer cpeer_…
Content-Type: application/json
```

Requires an **owner** or **admin** token. Only the supplied fields are changed; omitted fields keep their existing value. Accepts `daily_limit_usd`, `monthly_limit_usd`, `alert_thresholds`, `window`, `time_zone`, `label`, `description`, and `enabled`. Switching `window` to `rolling` drops the stored time zone; `time_zone: null` clears it (UTC). The same `-1`-for-unlimited rule applies to the limit fields.

```json
{
  "monthly_limit_usd": 1500,
  "alert_thresholds": [0.75, 0.9, 1.0],
  "enabled": true
}
```

#### Response

`200 OK` with the updated budget object. A `budgetId` that does not resolve to a budget policy in the project returns 404.

### Delete budget

```http
DELETE /api/client/v1/budgets/:budgetId
Authorization: Bearer cpeer_…
```

Requires an **owner** or **admin** token.

#### Response

```json
{ "deleted": true, "id": "665f…" }
```

Returns 404 if the id is not a budget policy in the project.

## Errors

| Status | Cause |
|---|---|
| 400 | Invalid `from`/`to` date, bad `group_by`, unknown `domain`/`scope`, non-negative-number rule violated, or neither limit supplied on create. An unknown `window`, an unknown `time_zone` on a calendar budget, or an alert threshold outside 0–1 (or more than 10) also return 400, with a `code` (`invalid_budget_window`, `invalid_time_zone`, `invalid_alert_thresholds`). |
| 401 | Missing or invalid API token. |
| 403 | Budget create/update/delete attempted without an owner/admin token. |
| 404 | `budgetId` is not a budget policy in the project. |
| 500 | Internal error. |

## Example

Create a budget, then check its status:

```bash
# Create a tenant-wide monthly cap with alerts at 80% and 100%
curl -X POST https://your-console.example.com/api/client/v1/budgets \
  -H "Authorization: Bearer cpeer_…" \
  -H "Content-Type: application/json" \
  -d '{
        "label": "Prod LLM cap",
        "domain": "llm",
        "scope": "tenant",
        "monthly_limit_usd": 1000,
        "alert_thresholds": [0.8, 1.0]
      }'

# Current usage vs limits for this token's LLM spend
curl https://your-console.example.com/api/client/v1/budgets/status?domain=llm \
  -H "Authorization: Bearer cpeer_…"

# Spend report grouped by day for May
curl "https://your-console.example.com/api/client/v1/spend/report?from=2026-05-01&to=2026-06-01&group_by=day" \
  -H "Authorization: Bearer cpeer_…"
```
