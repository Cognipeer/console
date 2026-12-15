# Data Retention

Every log the console writes ages out under one policy: model calls, tool and MCP calls, guardrail evaluations, Knowledge Engine and web search queries, agent traces, browser sessions, crawl results, batch and OCR items, alerts, usage totals and the audit log. A duration belongs to a **data class**, not to a table. The prompt stored with a model call is `content` and is cleared early. The call record itself is `telemetry` and is deleted later.

Every class has a built-in default, and every registered collection belongs to a class, so nothing is kept forever unless a policy says so. The one exception is chat history (`conversations`): it is the users' own history, not a log, and is kept until the user deletes it unless the tenant sets a duration.

## Data classes

| Class | What it covers | Default | Range (hosted; on-prem up to 3650) | Expired rows are |
|-------|----------------|---------|-------|------------------|
| `content` | Prompts, responses, tool payloads, queries, extracted text, page bodies, screenshots, batch output files | 30 days | 1–90 | **redacted**: the content fields are cleared and the row stays. One exception: an agent session's event log is all content, so its rows are deleted, never before 30 days |
| `telemetry` | Model, tool, MCP, guardrail, Knowledge Engine, reranker, web search and vector query logs | 90 days | 30–400 | deleted |
| `trace` | Agent trace sessions and their events, trace threads, browser sessions and steps | 30 days | 7–180 | deleted |
| `jobs` | Crawl results, batch and OCR items, browser flow runs, vector migration and re-index runs | 90 days | 30–365 | deleted (never while running) |
| `metrics` | Inference server metrics, Device Center events | 45 days | 7–180 | deleted |
| `alerts` | Resolved alerts, resolved or closed incidents | 180 days | 90–730 | deleted (never while open) |
| `audit` | Audit log, config change log, MCP server change log (Enterprise: portal change log) | 365 days | 365–3650 | deleted; append-only, see [The audit trail](#the-audit-trail) |
| `usage` | Daily usage totals (billing and the usage reports) | 760 days | 400–1095 | deleted |
| `results` | Evaluation, red-team and analysis runs, cost prescription reports | 365 days | 90–3650 | deleted (never while running) |
| `conversations` | Chat history: agent sessions and Portal chats, with their state, ratings, pending actions, session memory and analysis results | until the user deletes it | until deleted, or 1–3650 | deleted the way a user's delete removes them (never while a turn is running) |
| `delivery` | Webhook and alert deliveries, scheduler claims | its own mechanism, see below | | deleted |

### Conversations and memory

A `conversations` duration counts from a conversation's **last activity**, so a chat that is still in use does not expire. An expired conversation goes the same way as when its user deletes it:

- its stored state, runtime events, pending actions and message ratings;
- its sandbox and its session files;
- the memory written for that session (`scope: session`), vectors included;
- the analysis results about it.

Memory written for a user or an agent outlives the conversation that wrote it.

A memory store's TTL (`ttlDays`) is enforced by the engine whatever the policy says: an item past its `expiresAt` is deleted together with its vector. Before, an expired item was only hidden from searches.

Each conversation and memory item is checked again at the moment it is deleted. The row goes first, and only if it still qualifies: a conversation must still be idle and past the cut-off, and a memory item must still be expired. Only then do its state, files, sandbox, vectors and derived copies go. A conversation whose turn started after the sweep read it, or a memory item whose expiry was renewed in that time, stays whole.

Before a row goes, the sweep writes down what its cleanup still needs (where the state, files, sandbox and vectors are, never their content). If a cleanup step fails after the row is gone, the next sweep finishes it from that note, and the run shows the failed step as an error until then. Every sweep and purge slice that acts on the class resumes these notes first, whether or not it has anything of its own to delete (with chat history kept until deleted, a purge's unfinished cleanup is finished by the next sweep), within half its time budget. A note whose step fails again stays for the next run; the other notes and the run's own deletes go on. A step of a cleanup counts as done only when it succeeded: the sandbox, the session memory (with its vectors) and the analysis results of a deleted conversation are retried from the note too. A memory item's store is looked up before the item is deleted, so a failed lookup leaves both the item and its vector for the next sweep.

A manual **Older than N days** purge touches chat history only when `conversations` is among the chosen classes.

`audit` never goes below `RETENTION_AUDIT_MIN_DAYS`. The records retention leaves about its own deletions are kept for `RETENTION_RECORDS_DAYS` (three years by default), and nothing else can shorten that.

### Presets

A tenant picks a starting point, then changes single classes if it needs to. The presets are engineering defaults, not legal advice.

| Preset | content | telemetry | trace | jobs | metrics | alerts | audit | usage | results |
|--------|---------|-----------|-------|------|---------|--------|-------|-------|---------|
| Standard (the built-in defaults) | 30 | 90 | 30 | 90 | 45 | 180 | 365 | 760 | 365 |
| Minimal | 7 | 30 | 14 | 30 | 45 | 90 | 365 | 400 | 180 |
| EU AI Act high-risk | 30 | 180 | 180 | 180 | 45 | 365 | 365 | 760 | 3650 |
| Finance | 30 | 365 | 90 | 180 | 45 | 365 | 1095 | 1095 | 1095 |

EU AI Act high-risk keeps automatically generated logs for at least six months (art. 19, 26(6)) and evaluation results as technical documentation (art. 18).

No preset sets `conversations`: chat history stays until the user deletes it until the tenant chooses a duration (or a cap bounds it, see below).

### Reports keep their history

Reports of past periods read daily rollups, not the raw logs, so they keep working after the raw rows are gone:

- `usage_daily` (the `usage` class) is written together with the model, tool, MCP, guardrail, search and trace records. Its shortest duration, 400 days, is at least the longest `telemetry` or `trace` duration, and a manual purge never takes it below that.
- Agent trace sessions and their events are deleted only once the daily tracing rollup (`agent_tracing_daily`) holds their day. Before each scheduled sweep and each manual purge slice, the rollup compacts every closed day (a UTC day of the sessions' `createdAt`, one day after it ends), within half the slice's budget. The `usage` class deletes the rollup's totals at its duration but keeps its per-day completion markers (one row a day), so compaction continues where it stopped and never starts over. Until a day is compacted, the `trace` class keeps its sessions past their duration, in a scheduled sweep and in a manual purge alike; the purge preview marks such a target with `heldBy`. The tracing dashboard and the agent totals read the days before that line from the rollup, so their history outlives the sessions (see [Tracing](./tracing.md#history-past-the-retention)). Content redaction does not wait: at the `content` duration a held session loses its error text and the client's agent and config records (its status, timing and counters stay), and each of its steps loses its sections, metadata and error, keeping the section shells and the error type so the timeline still reads.

Before it deletes anything, a scheduled sweep or a manual purge records how far it is about to delete, per class and project scope (the record is only ever moved forward; if it cannot be saved, nothing is deleted). A report that reads raw rows from a line on and a rollup before it never puts that line before this record: after a duration is raised, or a shorter project setting is removed, the days already deleted still come from the rollup. Deletions made before this record existed are not in it.

### Collections with their own mechanism

These were aged out before the central engine existed and keep their own mechanism. The retention page lists them with their default so every duration is in one place.

| Collection | Default | Set by |
|------------|---------|--------|
| `agent_runs` | 30 days | `AGENT_RUN_RETENTION_DAYS` |
| `agent_session_events` | 30 days | `AGENT_SESSION_EVENT_RETENTION_DAYS` |
| `webhook_deliveries` | 30 days | `WEBHOOK_DELIVERY_RETENTION_DAYS` |
| `agent_trigger_deliveries` | 7 days | built in |
| `alert_deliveries` | 30 days | built in |
| `scheduler_claims` | at most 7 days | the expiry stored on each claim |
| `entity_metrics` | 45 days | `ENTITY_METRICS_RETENTION_DAYS` |
| Agent session files | 30 days | each agent's `attachments.retentionDays` |

## How a duration is decided

The last of these that is set wins:

1. the class default (table above);
2. the deployment default, `RETENTION_<CLASS>_DAYS` (for example `RETENTION_TELEMETRY_DAYS=180`);
3. the tenant policy;
4. a project exception.

The result is then clamped between the class floor and the class cap.

For `conversations`, `0` means "until the user deletes it". Going from that to a number of days is a shortening. It holds only while no plan or deployment cap bounds the class: under such a cap, `0` is refused when a policy is saved, and a policy saved earlier with `0` keeps chat history for the cap.

**Caps.** A class's cap is the shortest of:

- on hosted (SaaS) deployments, the class maximum (the end of the range in the table above). On-prem no class maximum applies: any class may be kept up to 3650 days;
- the deployment cap, `RETENTION_<CLASS>_MAX_DAYS` (optional, unset by default);
- on hosted deployments, the tenant's plan (`limits.retention.<class>` in its license).

A floor always beats a cap: the start of each range in the table still applies on-prem, and `audit` never goes below `RETENTION_AUDIT_MIN_DAYS`, whatever the plan says. The deployment cap can only lower the ceiling, never raise it. A number above the cap is refused when a policy is saved ("your plan allows up to N days"). A sweep clamps anything saved earlier to the cap.

The same cap bounds the per-entity settings that keep data: an AI App Gateway's request days (`telemetry`) and content days (`content`), and an agent's attachment days (`jobs`). A save is refused only when it raises one of them above the cap: a gateway or agent saved with a longer value stays editable. Each of these sweeps (the gateway retention reaper, the session file sweep) cuts what it keeps to the cap in force, and logs the gateway or agent it cut and the number of days that applied.

**Plan changes.** An upgrade raises a cap at once; it never raises a tenant's own lower choice. A lower cap (a downgrade, or a cap a plan gains) waits `RETENTION_PLAN_DOWNGRADE_GRACE_DAYS` (14 by default) before it shortens anything. Until then the settings screen shows the coming change per class. A further cut during a grace keeps that grace's date. A downgrade seen after a grace has ended waits a grace of its own. A deployment cap set later applies to the policy at once, like `RETENTION_<CLASS>_DAYS`.

**Presets under caps.** The settings screen offers each preset within the tenant's bounds: a number above the cap is cut to it, and one below a floor is raised to it. Choosing a preset and saving never fails on a cap. A number typed above the cap is still refused.

Per-entity settings had no cap before, so every cap over them waits out the same grace, including the class maximum (hosted) and a deployment cap. The first sweep after an upgrade records each cap as coming, and the settings screen lists it with its date. On a hosted deployment, a gateway set to keep content 180 days keeps 180 days until then. After that date its sweep removes content older than 90 days. On-prem the same gateway keeps 180 days unless the operator sets a lower `RETENTION_CONTENT_MAX_DAYS`.

**Project exceptions.** A project can keep a class longer or shorter than the rest of the tenant, for example a regulated project that keeps telemetry for a year. Rows with no project follow the tenant duration.

**Shortening waits.** A save that would make anything expire sooner keeps the old number for `RETENTION_SHORTEN_DELAY_HOURS` (24 by default). The new policy shows as pending and can be cancelled until then. Lengthening applies at once.

## How it runs

The engine runs on the queue provider: BullMQ when Redis is configured, the in-process queue otherwise. No database TTL index is involved. Every `RETENTION_INTERVAL_SECONDS`, one tick per cluster queues one sweep per tenant.

A sweep works through the tenant's collections in batches of `RETENTION_BATCH_SIZE` and for at most `RETENTION_BUDGET_SECONDS`, then queues its own continuation. Deletes run before redactions. A per-tenant lock in the cache keeps two sweeps, or a sweep and a manual purge, off the same tenant.

Redaction remembers how far it got (a watermark in the cache), so each sweep only looks at newly expired rows. A watermark keeps the range it cleared: a redaction that stopped at a delete cut-off cleared only the rows above it, so when that delete stops acting (enforcement changed to content only) the next sweep scans the whole range once. Rows that arrive late with an old timestamp are left to the delete phase. A watermark belongs to its redaction's definition: the table, the time field and the fields it clears. When an upgrade changes that definition (a redaction clears one more field), the first sweep after it scans the whole range once, so older rows lose the new field too; no reset is needed. After a restore or a copy from another database, run `npm run retention:reset-watermarks` (all tenants, or `-- --tenant <slug>`): the next sweep then looks at every expired row again. Without a shared cache (`CACHE_PROVIDER=none`) the watermarks live in the process and a restart forgets them.

A redaction that depends on a row's state keeps no watermark. This covers a finished agent run, a closed browser session and an ended realtime call. Each sweep looks at the whole window again and skips rows already cleared. So a row skipped while its job ran or its callback was owed is cleared by the first sweep after that changes.

An agent run keeps its input, answer and callback secret while its callback is owed: pending, a caller waiting, or failed with retries left. A failed callback is retried from that stored result and signed with that secret. The content goes once the callback is delivered or answered, or once retries are exhausted. A run's content days count from when the run ended, and its content never goes sooner than a day after that end, even in a manual purge. The callback that a run's end owes is recorded right after the end, so that day covers it.

**Stored files.** Some rows point at a file in a file bucket: the screenshot or PDF a browser session step saved, the document uploaded with an OCR job, and the output file a batch job wrote. The file goes first (the object, then its file record), the row or its pointer second:

- a browser step's screenshot or PDF goes when the step's `content` expires (the step stays until `trace`);
- an OCR job's uploaded original goes with its item (`jobs`). A bucket file the job only read stays;
- a batch job's output file goes when `content` expires, counted from the job's completion. The job stays (its counts and usage), and its `output_file` reads `null` from then on.

A file that cannot be removed (its storage is switched off or unreachable) keeps its row and its pointer, and the sweep reports an error until it succeeds. When the bucket or its storage provider no longer exists, the file record is dropped and the object is logged (`retention_file_orphaned`). A sweep or purge that removed files also leaves a destruction record of its own (event `retention.reaper`, mechanism `retention-files`).

::: warning Dry run is on by default
`RETENTION_DRY_RUN=true` until an operator turns it off: sweeps only count and record what they *would* delete. Run `npm run retention:inventory` to see per tenant and per collection what the first real sweep will do. A manual purge ("Clean now") always acts.
:::

**Turning enforcement on, class by class.** `RETENTION_ENFORCE_CLASSES=content` makes sweeps clear expired content while every other class still only counts, so no report changes and no row is deleted, with one exception: the agent session event log (`agent_session_events`), whose every field is content. Its rows are deleted at the `content` duration, but never before 30 days, since a live session resumes from that log. Independently of the policy, the log's own TTL (`AGENT_SESSION_EVENT_RETENTION_DAYS`, 30 days by default) still deletes its rows as before. `RETENTION_ENFORCE_TENANTS=acme:content,telemetry` enforces classes for one pilot tenant first. `RETENTION_DRY_RUN=false` enforces every class. When a delete class is not enforced, the redaction of the same rows does not stop at its cut-off: rows the delete would remove still have their content cleared.

**Proof and metrics.** Each sweep and purge that acted leaves a destruction record: totals per class, then one line per collection and project scope with its cut-off (`before`, `after`) and the rows deleted, redacted or (for a class not enforced) that would be. A sweep that only counted leaves one at most once a day. The tenant metrics endpoint (`/api/metrics`) adds `console_retention_*` gauges from the last sweep: when it ran, rows per class and action (`mode="enforced"` or `"dry_run"`), errors, and which classes are enforced.

On MongoDB each engine target gets an index on its age field, from the index manifest. Without it every batch would be a collection scan.

## Legal holds

A legal hold keeps data past its retention until the hold is released, for a dispute, an investigation or a regulator's request. While a hold is in force, scheduled sweeps, "Clean now", the platform operator's purge (`retention:purge`) and the previews leave the held data alone, whatever its age.

A hold has a **scope** and a set of **classes**:

- **Whole workspace**: every row of the held classes.
- **One project**: that project's rows of the held classes. Collections without a project (batch and OCR items, inference server metrics, Device Center events, destruction records) cannot be split by project, so a project hold keeps them whole for the classes it holds. Rows without a project are not held by a project hold.
- **Classes**: all of them (the default, and the safe choice) or a list. Deleting a row also destroys its content, so a hold on `content` also stops the deletes of the rows whose content retention clears, and of the parent rows they are deleted with.

A hold placed while a sweep or purge runs applies from its next slice, at most `RETENTION_BUDGET_SECONDS` later. When a hold is released, the next sweep removes what is past its duration, including what was held.

**Who places holds.** A tenant admin (`audit:admin`) places and releases the workspace's holds on the **Legal holds** tab. The platform operator places holds the tenant cannot release:

```bash
npm run retention:hold -- place --tenant acme --name "Case 42" --by "ops on-call" [--project <projectId>] [--classes content,trace] [--reason "..."] [--ref CASE-42]
npm run retention:hold -- list --tenant acme
npm run retention:hold -- release --tenant acme --id <holdId> --by "ops on-call"
```

The tenant sees operator holds on the Legal holds tab, but the API refuses to release them. Placing and releasing a hold writes a destruction record (`retention.hold.placed`, `retention.hold.released`). Sweep and purge records list the holds in force. A released hold stays listed, with who released it and when.

A hold is released once. When several people release it at the same time, the first request to write the release down wins; every answer names that request's actor and time, and one record is written. A request that arrives while the release is still being recorded waits up to 3 seconds for it, then answers `409` (retry it).

A release that fails part-way (the database or the audit store is unavailable) leaves the hold in force: retry it after 30 seconds (until then a retry answers `409`). The retry completes the release under the first attempt's name and time, and records it once: the record carries a stable id (`requestId` `retention-hold-release:<holdId>`) that the retry looks for before writing it. At most 100 holds are active at once; when two placements race for the last place, one or both are refused with `409` and can be retried.

**What holds do not cover yet.** Holds stop the retention engine only. These do not check holds yet:

- the collections with their own mechanism listed above;
- deletions a person makes (deleting a project, an agent, a conversation or a user);
- holds on one person or one conversation.

`isHeld()` in `src/lib/retention/holds.ts` is the check those deleters will call.

## The audit trail

- **Append-only.** Nothing changes or deletes an audit row (audit log, config change log, MCP server change log, and in the Enterprise edition the portal change log), except audit retention itself. Deleting a portal keeps its change history, which ends with the deletion.
- **Its own retention.** The `audit` class never goes below 365 days, or `RETENTION_AUDIT_MIN_DAYS` when that is higher. A tenant or a project can only choose a longer duration.
- **Not part of "Clean now".** A tenant purge never touches the audit trail, in either mode, and the API refuses `audit` in its classes. The scheduled sweep deletes audit rows once they pass the class duration.
- **Purged by hand only by the platform operator**, and never below the floor:

  ```bash
  npm run retention:purge -- --tenant acme --classes audit --older-than 730 --by "ops on-call" [--reason "..."] [--project <id>]
  npm run retention:purge -- --tenant acme --classes audit --older-than 730 --by "ops on-call" --confirm acme
  ```

  Without `--confirm <tenant slug>` the command only counts. It leaves the data under a legal hold alone and lists the holds it respected; to purge what a hold keeps, release the hold first. Destruction records are never purged by hand, in either mode (`--policy` or `--older-than`): only the scheduled sweep removes them, after `RETENTION_RECORDS_DAYS`.
- **Every deletion of audit rows is recorded.** Besides the run's own record, each sweep or purge that really deleted audit rows writes a `retention.audit.deleted` record. It holds the mechanism (sweep or purge), who asked (tenant or operator, with the operator's name and reason), and per collection the duration, the cut-off and the number of rows. Like every destruction record it is kept for `RETENTION_RECORDS_DAYS`, longer than the audit floor.

## Settings screen (Enterprise)

**Settings › Data retention** shows:

- the effective duration of every class and where it comes from (default, deployment, tenant, project, or the plan or deployment cap that lowered it);
- the allowed range of every class, with "your plan" when the plan sets the upper bound, and a notice when a lower plan cap is coming;
- for gateway and agent settings, the cap in force, and a notice with the date while a cap waits out its grace;
- what the last sweep did;
- every collection and its mechanism.

The screen has these tabs:

- **Policy**: preset and per-class durations, with an impact preview before saving.
- **Project exceptions**: per-project overrides.
- **Legal holds**: the holds in force and released ones; place a hold or release one.
- **Destruction records**: what each sweep and purge deleted and redacted, operator purges, every deletion of audit rows, and when holds were placed and released.

**Clean now** purges history on demand. Choose a mode:

- **Apply the policy now**: what the next sweep would do, without waiting.
- **Older than N days**: everything in the chosen classes, optionally for one project.

The preview shows the row counts. The purge starts only after you type the workspace slug, then shows its progress and can be cancelled. These limits always hold:

- the audit trail is never part of it (see [The audit trail](#the-audit-trail));
- `usage` never goes below its minimum;
- running jobs and open incidents are never touched.

Reading the page needs `audit:read`. Changing the policy, purging, and placing or releasing a hold need `audit:admin`.

## API

All routes are tenant-scoped session routes under `/api/retention`.

| Method | Path | Purpose |
|--------|------|---------|
| `GET` | `/api/retention` | Effective classes with source, cap (`maxDays`, `capSource`, `planCapPending`) and `purgeable` (whether "Clean now" may pick them), targets, mechanisms (per-entity ones with `capDays` and `capPending`), presets, engine state, last sweep, current purge. A class that may keep rows until the user deletes them has `untilDeleted: true`, and `days: 0` then means exactly that (a save may choose it while `capSource` is `class`) |
| `PUT` | `/api/retention/policy` | Save `{ preset, classes, projects }`; `400` with the field for a number above its cap, or for `0` ("until deleted") under a plan or deployment cap |
| `DELETE` | `/api/retention/policy/pending` | Cancel a pending shortening |
| `POST` | `/api/retention/policy/preview` | Rows a draft policy would delete or redact now |
| `POST` | `/api/retention/purge/preview` | Rows a purge would touch |
| `POST` | `/api/retention/purge` | Start a purge: `{ mode: 'policy' \| 'olderThan', days?, classes?, projectId?, confirm }`, where `confirm` is the workspace slug. Never touches `audit`; `400` when `classes` names it. Answers `202`, or `409` while another purge runs |
| `GET` | `/api/retention/purge` | Status of the current or last purge |
| `DELETE` | `/api/retention/purge` | Cancel the running purge after its current batch |
| `GET` | `/api/retention/runs` | Destruction records (audit rows of service `retention`) |
| `GET` | `/api/retention/holds` | Legal holds, active and released, newest first |
| `POST` | `/api/retention/holds` | Place a hold: `{ name, scope: { kind: 'tenant' } \| { kind: 'project', projectId }, classes?: 'all' \| [class], reason?, ref? }`. Answers `201`; `400` for an unknown project; `409` past 100 active holds |
| `DELETE` | `/api/retention/holds/:id` | Release a hold. `403` for a hold the platform operator placed, `409` when already released or while its release is being recorded |

Both previews also return `holds`, the holds in force whose data they left out.

## Tenant offboarding

When a workspace is closed for good, its data is destroyed and a destruction certificate is kept. Nothing starts on its own: a lapsed licence only restricts the plan. The operator previews and requests a deletion:

```bash
npm run tenant:offboard -- --tenant acme --preview [--window-days 30]   # what would go and what would stay; reads only
npm run tenant:offboard -- --tenant acme --schedule --by "ops on-call" [--reason "..."] [--window-days 30]
npm run tenant:offboard -- --tenant acme --cancel --by "ops on-call"
npm run tenant:offboard -- --tenant acme --status    # state, steps done, certificate
npm run tenant:offboard -- --tenant acme --run       # what is due now, without waiting for the hourly tick
```

The preview lists each file bucket and vector index with what happens to it (`delete` on storage the platform runs, `retain` on storage the customer brought), the rows of each table of the tenant database (the audit trail apart: it stays until its floor), the main-database rows (access rows go with the purge, billing rows stay their years), and the legal holds in force, which the purge would wait for.

A window shorter than 7 days needs `--confirm <slug>`, whether `--window-days` or the deployment default (`TENANT_OFFBOARDING_WINDOW_DAYS`) sets it; the window checked is the window scheduled. A deployment with one shared MongoDB database (`MONGODB_SINGLE_DATABASE`) cannot offboard a tenant: the preview and the request answer `409 single_database`.

| State | What happens |
|-------|--------------|
| `scheduled_for_deletion` | The export window, `TENANT_OFFBOARDING_WINDOW_DAYS` (30 by default). The workspace works as its licence allows, so people can export their data. The request can be cancelled. |
| `purging` | The first run after the window closes the workspace. Sessions end (`401`, code `tenant_closed`), every server refuses to open its database within a minute, and no sweep, job or request reaches it. The purge runs its steps, each recorded, so a run resumes where the last one stopped. It cannot be cancelled any more. |
| `deleted` | The tombstone: the tenant row keeps its id, slug, company name and the certificate. The slug is never given out again; the licence fields are cleared. |

The purge steps:

1. **access**: main-database rows that reach the workspace (API tokens, the login directory, plan counters, routing indexes).
2. **storage**, 15 minutes after closing so running work drains: files and vector indexes on storage the platform runs. Storage the customer brought (their own bucket or vector provider) is not touched; it is listed in the certificate as retained.
3. **data**: the tenant database, except the audit trail.
4. **verify**, an hour later: the same once more, for anything written while the purge ran.

**Legal holds win.** While any hold is in force on the tenant, the workspace is not closed and a running purge stops before its next step (`blockedBy: legal_hold`). It goes on when every hold is released.

**What stays, and for how long.** The audit trail stays in the tenant database, readable by the operator only, until the audit floor has passed (`RETENTION_AUDIT_MIN_DAYS` after deletion); then it goes too, with what is left of the tenant database. The billing records (credit ledger, monthly plan meters) stay `TENANT_OFFBOARDING_BILLING_YEARS` (10 by default) and then go. Each of these is added to the certificate.

**The certificate** lists the request (who, when, why), when the purge started and ended, the counts of every step, the stores retained, the dates the audit trail and billing records go, and a SHA-256 digest of all of it. Read it with `--status`.

The counts hold however many runs a step takes. Each piece of work (a main table, a pass over the tenant database, a page of files, a bucket, an index) is recorded on the tenant before it starts, with what it will remove, and counted once it is done. When a run fails or stops part-way, the next run counts what that piece removed (what is gone now) before it goes on. Nothing removed is left out, and nothing is counted twice.

The purge runs on the `tenant-offboarding` queue: every hour and once shortly after start-up, one tenant at a time under a cluster lock, in slices of a few minutes.

**One change at a time.** A request, a cancel and the purge's runs change a tenant one at a time, and each only if the tenant is still as it read it: every change replaces a version stamp on the tenant's offboarding record, and checks the stamp it read. A cancel that succeeded is final: no run or request that read the tenant before it changes the workspace afterwards. A request or cancel that meets a run in progress waits for it, up to 10 seconds, then answers `409 offboarding_busy` (retry).

A vector index counts as deleted only once its provider has removed it, or has said the index does not exist (an HTTP 404 or the provider's own not-found error). A network, DNS or permission failure keeps the index and its record, and the storage step fails and is retried at the next run.

## Configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `RETENTION_ENGINE_ENABLED` | Scheduled sweeps; with `false` only a manual purge runs | `true` |
| `RETENTION_DRY_RUN` | Sweeps only count. Turn off after checking `npm run retention:inventory` | `true` |
| `RETENTION_ENFORCE_CLASSES` | While `RETENTION_DRY_RUN` is on, these classes (comma-separated, e.g. `content`) act anyway. An unknown class refuses start-up | — |
| `RETENTION_ENFORCE_TENANTS` | Pilot tenants: `slug:class,class;slug2:class`. Classes enforced for that tenant (slug or database name) on top of `RETENTION_ENFORCE_CLASSES` | — |
| `RETENTION_INTERVAL_SECONDS` | How often the cluster-wide tick queues the sweeps (minimum `60`) | `3600` |
| `RETENTION_BUDGET_SECONDS` | How long one sweep slice may run before it queues its continuation (`10`–`840`) | `240` |
| `RETENTION_BATCH_SIZE` | Rows per delete or redact batch (`50`–`5000`) | `500` |
| `RETENTION_SHORTEN_DELAY_HOURS` | How long a shortened duration waits before it applies (`0`–`168`) | `24` |
| `RETENTION_AUDIT_MIN_DAYS` | Floor for the `audit` class, for every tenant and the operator purge; it only raises the class minimum of 365 (minimum `30`) | `365` |
| `RETENTION_RECORDS_DAYS` | How long destruction records are kept (minimum `1095`) | `1095` |
| `RETENTION_<CLASS>_DAYS` | Deployment default for one class (`CONTENT`, `TELEMETRY`, `TRACE`, `JOBS`, `METRICS`, `ALERTS`, `AUDIT`, `USAGE`, `RESULTS`, `CONVERSATIONS`). Unset `CONVERSATIONS` keeps chat history until the user deletes it | the class default |
| `RETENTION_<CLASS>_MAX_DAYS` | Deployment cap for one class: lowers the ceiling (the class maximum on hosted deployments, 3650 days on-prem; see "Caps"). A `CONVERSATIONS` cap also bounds chat history kept until deleted | unset |
| `RETENTION_PLAN_DOWNGRADE_GRACE_DAYS` | How long a lower cap waits before it shortens anything: a plan cap, or any new cap over gateway and agent settings (`0`–`90`) | `14` |
| `TENANT_OFFBOARDING_WINDOW_DAYS` | Export window of a tenant deletion that names none (`0`–`365`) | `30` |
| `TENANT_OFFBOARDING_BILLING_YEARS` | How long a deleted tenant's billing records are kept (`1`–`30`) | `10` |

## Not covered yet

- Legal holds on one person or one conversation, and holds checked by the deleters outside the engine (see [Legal holds](#legal-holds)).
- Export before deletion.
- Data-subject requests (delete everything about one person).
- Moving the older mechanisms listed above into the engine.
